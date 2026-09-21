package zfs

import (
	"regexp"
	"strconv"
	"strings"
)

// Vdev is one leaf device in a pool's config block: the physical member whose
// state and error counters say which drive is in trouble.
type Vdev struct {
	// Device is a real node (/dev/sda1) rather than the partition UUID TrueNAS
	// names vdevs by, courtesy of `zpool status -LP`. It is usually a
	// *partition*; the web side maps it to its whole disk before joining to a
	// drive record.
	Device string `json:"device"`
	// State is zpool's own vocabulary (ONLINE, DEGRADED, FAULTED, OFFLINE,
	// UNAVAIL, REMOVED), uppercased and otherwise passed through rather than
	// mapped, so an unfamiliar state still reaches the user.
	State string `json:"state"`
	Read  uint64 `json:"read"`
	Write uint64 `json:"write"`
	Cksum uint64 `json:"cksum"`
	// Note is the state annotation zpool appends after the counters ("too many
	// errors", "cannot open", "(resilvering)") — why this vdev is in the state
	// it is in.
	Note string `json:"note,omitempty"`
	// Trim is `zpool status -t`'s trim column ("untrimmed", "trim
	// unsupported"), split out of the same trailing text because it says
	// nothing about vdev health and read as a Note it explained failures it
	// had no bearing on (#288).
	Trim string `json:"trim,omitempty"`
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
}

// The parsers below are pure, so they are table-tested against captured output
// without exec. Each reports ok=false when the text carries no `state:` line at
// all, which is how an empty or error response is told apart from a healthy
// pool with nothing else to report.

func parsePoolStatus(name, status string) (PoolStatus, bool) {
	health, found := parsePoolHealth(status)
	if !found {
		return PoolStatus{}, false
	}
	return PoolStatus{
		Name:       name,
		Health:     health,
		StatusText: parseSection(status, "status"),
		ErrorsText: parseSection(status, "errors"),
		Vdevs:      parseVdevs(status),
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

// topLevelKeys is a fixed set rather than "anything before a colon" because
// continuation lines routinely contain colons — timestamps in a scan line, URLs
// in a see line — and treating those as new fields would truncate the paragraph
// they belong to. An unknown field is read as continuation text, degrading to
// slightly-too-long prose rather than to silently lost output.
var topLevelKeys = map[string]bool{
	"pool": true, "state": true, "status": true, "action": true,
	"see": true, "scan": true, "scrub": true, "config": true,
	"errors": true, "checkpoint": true, "remove": true, "trim": true,
}

// fieldName returns the top-level field a line starts, if any. Indentation is
// deliberately not consulted: zpool right-aligns its keys and indents
// continuations, but whether the indent arrives as tabs or spaces varies with
// how the text was captured, so keying on it would make the parser depend on
// the transport rather than the format.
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

// parseVdevs extracts the leaf devices from the `config:` block, identifying a
// leaf by its name being an absolute path — exactly what -LP guarantees for a
// device that is present. Container rows (the pool itself, raidz1-0, mirror-0,
// logs, cache, spares) never are, so this needs no list of container types to
// keep in step with OpenZFS.
//
// The tradeoff: a device with no resolvable path — one fully removed, which
// zpool then names by GUID — produces no row. The pool's own `state:` line
// still reports DEGRADED, so the condition is never silent; it just cannot be
// attributed to a drive, and naming a drive we cannot locate would be worse.
//
// UNVALIDATED(#276): healthy, degraded, resilvering and spare-INUSE layouts are
// all captured (test/hostsim/testdata/zpool). FAULTED, UNAVAIL and REMOVED
// leaves, and any non-zero counter, are still unseen — states pass through
// uppercased rather than mapped, so the risk is the row shape, not the word.
func parseVdevs(status string) []Vdev {
	var (
		vdevs         []Vdev
		inConfigBlock bool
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
		if len(fields) < 2 || !strings.HasPrefix(fields[0], "/") {
			continue
		}
		state := strings.ToUpper(fields[1])
		// A spare sits in the config block looking like a member, but AVAIL is
		// a healthy idle spare and INUSE trails free text where the counters
		// would be. Reported as members they grade `warning` and get counted as
		// devices that are not ONLINE.
		if state == "AVAIL" || state == "INUSE" {
			continue
		}
		vdev := Vdev{Device: fields[0], State: state}
		if len(fields) >= 5 {
			vdev.Read = parseCount(fields[2])
			vdev.Write = parseCount(fields[3])
			vdev.Cksum = parseCount(fields[4])
			if len(fields) > 5 {
				vdev.Note, vdev.Trim = splitTrimAnnotation(strings.Join(fields[5:], " "))
			}
		}
		vdevs = append(vdevs, vdev)
	}
	return vdevs
}

// Any parenthesised group mentioning trim: "(untrimmed)", "(trim
// unsupported)", "(trimming)", "(73% trimmed, started at ...)". Matching the
// word rather than the fixed set keeps an unfamiliar wording out of Note,
// which is the direction worth being wrong in.
var trimAnnotation = regexp.MustCompile(`(?i)\(([^)]*trim[^)]*)\)`)

// A sequential rebuild scopes its scan line to the vdev being rebuilt —
// `resilver (mirror-0) in progress` — and OpenZFS 2.3 prints no "rebuild in
// progress" line at all, so matching only that wording read every rebuild as a
// healing resilver (#276). The healing form carries no parenthesised vdev.
var rebuildScan = regexp.MustCompile(`resilver \([^)]+\) in progress`)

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

// parseCount reads an error counter, expanding zpool's abbreviations (1.2K). A
// precise count is not what these are for — any non-zero reading means the same
// thing to a reader — so an unparseable value yields 0 rather than failing the
// whole status parse.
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
//
// UNVALIDATED(#276): expansion is still matched from OpenZFS's documented
// wording — an unmatched line yields no kind, the safe direction to be wrong in,
// but a running expansion then reads as an idle pool.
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
		case strings.Contains(lower, "expansion in progress"):
			add(Expand)
		}
	}
	// A sequential resilver reports itself twice: the scan line above, and
	// "(resilvering)" on each vdev being rebuilt. One operation, so the more
	// specific kind wins — otherwise every rebuild would also register as a
	// healing resilver.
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
