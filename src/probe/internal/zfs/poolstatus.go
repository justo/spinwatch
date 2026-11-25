package zfs

import (
	"regexp"
	"strconv"
	"strings"
)

// Vdev is one leaf device in a pool's config block: the physical member whose
// state and error counters say which drive is in trouble.
type Vdev struct {
	// A real node rather than the partuuid TrueNAS names vdevs by, courtesy of
	// -LP. Usually a partition; the web side maps it to its whole disk.
	Device string `json:"device"`
	// Uppercased and otherwise passed through rather than mapped, so an
	// unfamiliar state still reaches the user.
	State string `json:"state"`
	Read  uint64 `json:"read"`
	Write uint64 `json:"write"`
	Cksum uint64 `json:"cksum"`
	// The annotation zpool appends after the counters ("too many errors",
	// "(resilvering)") — why this vdev is in the state it is in.
	Note string `json:"note,omitempty"`
	// `-t`'s trim column, split out of the same trailing text: read as a Note
	// it explained failures it had no bearing on (#288).
	Trim string `json:"trim,omitempty"`
	// Which section of the config block the leaf sits in (#310).
	Class Class `json:"class,omitempty"`
	// The top-level vdev holding the leaf ("raidz2-0", "mirror-1"); empty for a
	// single-disk vdev. A spare-N or replacing-N in between is not the vdev.
	Group string `json:"group"`
	// Whether the disk spins, so a consumer can name the SSDs it does not
	// monitor (#310). Nil when the probe could not tell.
	Rotational *bool `json:"rotational,omitempty"`
}

// Class is a leaf's role in its pool: what an event on it means differs by
// role — a faulted cache device does not degrade the pool, a SLOG never sleeps.
type Class string

const (
	ClassData    Class = "data"
	ClassLog     Class = "log"
	ClassCache   Class = "cache"
	ClassSpare   Class = "spare"
	ClassSpecial Class = "special"
	ClassDedup   Class = "dedup"
)

// zpool prints each non-data section as a bare header row. `logs`, `special`
// and `dedup` carry a trailing TAB that `cache` and `spares` do not.
var sectionHeaders = map[string]Class{
	"logs":    ClassLog,
	"cache":   ClassCache,
	"spares":  ClassSpare,
	"special": ClassSpecial,
	"dedup":   ClassDedup,
}

// PoolStatus is everything GET /pools reports for one pool. Health alone was
// the whole of it until #209: a faulted member could not be named, and a pool
// rebuilding after a fault reads ONLINE, so it looked perfectly healthy.
type PoolStatus struct {
	Name   string `json:"name"`
	Health string `json:"health"`
	// StatusText is the `status:` paragraph — zpool's human explanation when
	// something is wrong. Empty on a healthy pool.
	StatusText string `json:"status_text,omitempty"`
	// ErrorsText is the trailing `errors:` line ("No known data errors").
	ErrorsText string `json:"errors_text,omitempty"`
	Vdevs      []Vdev `json:"vdevs"`
	// Spares reading AVAIL, which Vdevs leaves out: /drives reports them in no
	// pool, since an idle spare is no member of it (#380).
	IdleSpares []string `json:"-"`
}

// ok=false when the text carries no `state:` line at all, which is how an empty
// or error response is told apart from a healthy pool.
func parsePoolStatus(name, status string) (PoolStatus, bool) {
	health, found := parsePoolHealth(status)
	if !found {
		return PoolStatus{}, false
	}
	vdevs, idleSpares := parseVdevs(status)
	return PoolStatus{
		Name:       name,
		Health:     health,
		StatusText: parseSection(status, "status"),
		ErrorsText: parseSection(status, "errors"),
		Vdevs:      vdevs,
		IdleSpares: idleSpares,
	}, true
}

func parsePoolHealth(status string) (health string, found bool) {
	for _, line := range strings.Split(status, "\n") {
		if rest, isState := strings.CutPrefix(strings.TrimSpace(line), "state:"); isState {
			if state := strings.ToUpper(strings.TrimSpace(rest)); state != "" {
				return state, true
			}
		}
	}
	return "", false
}

// A fixed set rather than "anything before a colon": continuation lines carry
// colons (scan timestamps, see URLs), and treating those as fields would
// truncate the paragraph they belong to.
var topLevelKeys = map[string]bool{
	"pool": true, "state": true, "status": true, "action": true,
	"see": true, "scan": true, "scrub": true, "config": true,
	"errors": true, "checkpoint": true, "remove": true, "trim": true,
	// An expansion reports beside `scan:`, not inside it, so an omission here
	// folds it into the paragraph before.
	"expand": true,
}

// Indentation is deliberately not consulted: tabs versus spaces varies with how
// the text was captured, which would make the parser depend on the transport.
func fieldName(line string) (key, value string, isField bool) {
	key, value, found := strings.Cut(strings.TrimSpace(line), ":")
	if !found || !topLevelKeys[key] {
		return "", "", false
	}
	return key, value, true
}

// parseSection returns a top-level `key:` field with its continuation lines
// joined into one string.
func parseSection(status, wanted string) string {
	var (
		parts     []string
		capturing bool
	)
	for _, line := range strings.Split(status, "\n") {
		key, value, isField := fieldName(line)
		if !isField {
			if capturing {
				if trimmed := strings.TrimSpace(line); trimmed != "" {
					parts = append(parts, trimmed)
				}
			}
			continue
		}
		if key == wanted {
			capturing = true
			if trimmed := strings.TrimSpace(value); trimmed != "" {
				parts = append(parts, trimmed)
			}
			continue
		}
		capturing = false
	}
	return strings.Join(parts, " ")
}

// A leaf is identified by its name being an absolute path — what -LP guarantees
// for a device that is present — so this needs no list of container types.
//
// The tradeoff: a fully removed device, which zpool names by GUID, produces no
// row. The pool's `state:` line still reports DEGRADED, so it is never silent.
func parseVdevs(status string) (vdevs []Vdev, idleSpares []string) {
	var (
		inConfigBlock bool
		sawPoolRow    bool
		class         = ClassData
		group         string
		topIndent     = -1
	)
	for _, line := range strings.Split(status, "\n") {
		key, _, isField := fieldName(line)
		if !inConfigBlock {
			if isField && key == "config" {
				inConfigBlock = true
			}
			continue
		}
		if isField { // the config block ends at the next top-level field
			break
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "NAME") {
			continue
		}
		fields := strings.Fields(trimmed)
		// Every vdev row carries a state; a lone word is a section header. One
		// we do not know keeps the data class rather than dropping its leaves.
		if len(fields) == 1 {
			class = sectionHeaders[fields[0]]
			if class == "" {
				class = ClassData
			}
			group, topIndent = "", -1
			continue
		}
		indent := len(line) - len(strings.TrimLeft(line, " \t"))
		if !sawPoolRow && !strings.HasPrefix(fields[0], "/") {
			sawPoolRow = true
			continue
		}
		if topIndent < 0 {
			topIndent = indent
		}
		// Only a row at top-level depth names the vdev; a top-level replacing-N is none.
		// UNVALIDATED(#563): a removed leaf's GUID row sits at its siblings' depth. If
		// it sat at vdev depth, the leaves after it would carry the GUID as their vdev.
		if !strings.HasPrefix(fields[0], "/") {
			if indent <= topIndent {
				topIndent, group = indent, fields[0]
				if transientVdev.MatchString(group) {
					group = ""
				}
			}
			continue
		}
		if indent <= topIndent {
			group = ""
		}
		state := strings.ToUpper(fields[1])
		// AVAIL is a healthy idle spare, and an INUSE one is already reported as
		// the data leaf doing the work. A spare in any other state is broken and
		// still reported, as a pool reads ONLINE with a dead spare.
		if class == ClassSpare && (state == "AVAIL" || state == "INUSE") {
			if state == "AVAIL" {
				idleSpares = append(idleSpares, fields[0])
			}
			continue
		}
		vdev := Vdev{Device: fields[0], State: state, Class: class, Group: group}
		if class == ClassSpare {
			// No counters on a spare row: the note follows the state directly.
			vdev.Note, vdev.Trim = splitTrimAnnotation(strings.Join(fields[2:], " "))
		} else if len(fields) >= 5 {
			vdev.Read = parseCount(fields[2])
			vdev.Write = parseCount(fields[3])
			vdev.Cksum = parseCount(fields[4])
			if len(fields) > 5 {
				vdev.Note, vdev.Trim = splitTrimAnnotation(strings.Join(fields[5:], " "))
			}
		}
		vdevs = append(vdevs, vdev)
	}
	return vdevs, idleSpares
}

var transientVdev = regexp.MustCompile(`^(spare|replacing)-\d+$`)

// Any parenthesised group mentioning trim: "(untrimmed)", "(trim
// unsupported)", "(trimming)", "(73% trimmed, started at ...)". Matching the
// word rather than the fixed set keeps an unfamiliar wording out of Note,
// which is the direction worth being wrong in.
var trimAnnotation = regexp.MustCompile(`(?i)\(([^)]*trim[^)]*)\)`)

// A sequential rebuild names the vdev — `resilver (mirror-0) in progress` — and
// 2.3 prints no "rebuild in progress" at all; a healing resilver names none.
var rebuildScan = regexp.MustCompile(`resilver \([^)]+\) in progress`)

// An expansion likewise names its vdev, so the documented "expansion in
// progress" never matched a real one (#276).
var expandScan = regexp.MustCompile(`expansion of \S+ in progress`)

// splitTrimAnnotation separates the trim column from the state note. Both land
// in the same trailing text, and a vdev prints both at once: a faulted member
// on a `-t` host reads "too many errors  (untrimmed)".
func splitTrimAnnotation(text string) (note, trim string) {
	matches := trimAnnotation.FindAllStringSubmatch(text, -1)
	if matches == nil {
		return text, ""
	}
	var trims []string
	for _, m := range matches {
		trims = append(trims, strings.TrimSpace(m[1]))
	}
	rest := strings.Join(strings.Fields(trimAnnotation.ReplaceAllString(text, " ")), " ")
	return rest, strings.Join(trims, ", ")
}

// Expands zpool's abbreviations (1.2K). Any non-zero reading means the same
// thing to a reader, so an unparseable value yields 0 rather than failing.
func parseCount(raw string) uint64 {
	if exact, err := strconv.ParseUint(raw, 10, 64); err == nil {
		return exact
	}
	multipliers := map[byte]uint64{'K': 1_000, 'M': 1_000_000, 'G': 1_000_000_000}
	if len(raw) > 1 {
		if multiplier, abbreviated := multipliers[raw[len(raw)-1]]; abbreviated {
			if scaled, err := strconv.ParseFloat(raw[:len(raw)-1], 64); err == nil {
				return uint64(scaled * float64(multiplier))
			}
		}
	}
	return 0
}

// parseScanState returns the maintenance kinds currently in progress. Only
// *in-progress* work matches: a finished scrub reads "scrub repaired …" and
// must not register, or every pool would look permanently busy after its last
// scrub.
func parseScanState(status string) []Kind {
	var kinds []Kind
	seen := map[Kind]bool{}
	add := func(kind Kind) {
		if !seen[kind] {
			seen[kind] = true
			kinds = append(kinds, kind)
		}
	}
	for _, line := range strings.Split(status, "\n") {
		lower := strings.ToLower(line)
		switch {
		case strings.Contains(lower, "scrub in progress"):
			add(Scrub)
		case strings.Contains(lower, "rebuild in progress"), rebuildScan.MatchString(lower):
			add(Rebuild)
		case strings.Contains(lower, "resilver in progress"), strings.Contains(lower, "resilvering"):
			add(Resilver)
		case strings.Contains(lower, "(trimming)"), strings.Contains(lower, "trim in progress"):
			add(Trim)
		case strings.Contains(lower, "(initializing)"), strings.Contains(lower, "initialize in progress"):
			add(Initialize)
		case strings.Contains(lower, "expansion in progress"), expandScan.MatchString(lower):
			add(Expand)
		}
	}
	// A rebuild reports itself twice — the scan line, and "(resilvering)" per
	// vdev — so the more specific kind wins.
	if seen[Rebuild] && seen[Resilver] {
		withoutResilver := kinds[:0]
		for _, kind := range kinds {
			if kind != Resilver {
				withoutResilver = append(withoutResilver, kind)
			}
		}
		kinds = withoutResilver
	}
	return kinds
}
