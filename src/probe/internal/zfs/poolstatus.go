package zfs

import (
	"regexp"
	"strings"
)

// Vdev is a leaf in the pool topology.
type Vdev struct {
	// A real node rather than the partuuid TrueNAS names vdevs by, courtesy of
	// -LP. Usually a partition; the web side maps it to its whole disk.
	Device string `json:"device"`
	State  string `json:"state"`
	Trim   string `json:"trim,omitempty"`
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

// PoolStatus contains the state and topology from zpool status.
type PoolStatus struct {
	Name   string `json:"name"`
	Health string `json:"health"`
	Vdevs  []Vdev `json:"vdevs"`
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

var topLevelKeys = map[string]bool{
	"pool": true, "state": true, "status": true, "action": true,
	"see": true, "scan": true, "scrub": true, "config": true,
	"errors": true, "checkpoint": true, "remove": true, "trim": true,
	"expand": true,
}

func parseVdevs(status string) (vdevs []Vdev, idleSpares []string) {
	var (
		inConfigBlock bool
		sawPoolRow    bool
		class         = ClassData
		group         string
		topIndent     = -1
	)
	for _, line := range strings.Split(status, "\n") {
		trimmed := strings.TrimSpace(line)
		key, _, colon := strings.Cut(trimmed, ":")
		isField := colon && topLevelKeys[key]
		if !inConfigBlock {
			if isField && key == "config" {
				inConfigBlock = true
			}
			continue
		}
		if isField { // the config block ends at the next top-level field
			break
		}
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
		// OpenZFS computes child indentation independently of the vdev name.
		// https://github.com/openzfs/zfs/blob/zfs-2.3.4/cmd/zpool/zpool_main.c#L3019-L3022
		if !strings.HasPrefix(fields[0], "/") && !vdevGUID.MatchString(fields[0]) {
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
		vdevs = append(vdevs, Vdev{
			Device: fields[0], State: state, Class: class, Group: group,
			Trim: parseTrim(strings.Join(fields[2:], " ")),
		})
	}
	return vdevs, idleSpares
}

var (
	transientVdev = regexp.MustCompile(`^(spare|replacing)-\d+$`)
	vdevGUID      = regexp.MustCompile(`^[0-9]+$`)
)

var trimAnnotation = regexp.MustCompile(`(?i)\(([^)]*trim[^)]*)\)`)
var activeTrimAnnotation = regexp.MustCompile(`\([0-9]+% trimmed, started at [^)]+\)`)

// A sequential rebuild names the vdev — `resilver (mirror-0) in progress` — and
// 2.3 prints no "rebuild in progress" at all; a healing resilver names none.
var rebuildScan = regexp.MustCompile(`resilver \([^)]+\) in progress`)

// An expansion likewise names its vdev, so the documented "expansion in
// progress" never matched a real one (#276).
var expandScan = regexp.MustCompile(`expansion of \S+ in progress`)

func parseTrim(text string) string {
	var trims []string
	for _, match := range trimAnnotation.FindAllStringSubmatch(text, -1) {
		trims = append(trims, strings.TrimSpace(match[1]))
	}
	return strings.Join(trims, ", ")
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
		if activeTrimAnnotation.MatchString(lower) {
			add(Trim)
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
