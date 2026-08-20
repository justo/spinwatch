package zfs

import (
	"strconv"
	"strings"
)

// Vdev is one leaf device in a pool's config block: the physical member whose
// state and error counters say which drive is in trouble.
type Vdev struct {
	// Device is the path zpool reported. `zpool status -LP` resolves symlinks
	// and prints full paths, so this is a real node (/dev/sda1) rather than the
	// partition UUID TrueNAS names vdevs by. It is usually a *partition*; the
	// web side maps it to its whole disk before joining to a drive record.
	Device string `json:"device"`
	// State is zpool's own vocabulary, uppercased and otherwise unmodified:
	// ONLINE, DEGRADED, FAULTED, OFFLINE, UNAVAIL, REMOVED. Passed through
	// rather than mapped so an unfamiliar state still reaches the user.
	State string `json:"state"`
	Read  uint64 `json:"read"`
	Write uint64 `json:"write"`
	Cksum uint64 `json:"cksum"`
	// Note is the free text zpool appends after the counters ("too many
	// errors", "corrupted data"). Empty when absent.
	Note string `json:"note,omitempty"`
}

// PoolStatus is everything GET /pools reports for one pool. Health alone was
// the whole of it until #209: a faulted member could not be named, and a pool
// rebuilding after a fault reads ONLINE, so it looked perfectly healthy.
type PoolStatus struct {
	Name   string `json:"name"`
	Health string `json:"health"`
	// StatusText is the `status:` paragraph — the human explanation zpool
	// offers when something is wrong. Empty on a healthy pool.
	StatusText string `json:"status_text,omitempty"`
	// ErrorsText is the trailing `errors:` line ("No known data errors").
	ErrorsText string `json:"errors_text,omitempty"`
	Vdevs      []Vdev `json:"vdevs"`
}

// parsePoolStatus turns `zpool status -LP <pool>` text into a PoolStatus. Pure
// (no exec) so it is table-tested against captured output. ok is false when the
// text carries no `state:` line at all, which is how an empty or error response
// is told apart from a healthy pool with nothing else to report.
func parsePoolStatus(name, status string) (PoolStatus, bool) {
	health, ok := parsePoolHealth(status)
	if !ok {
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

// topLevelKeys are the field names zpool status emits at the top level. A line
// is only treated as starting a new field when it begins with one of these.
//
// Deliberately a fixed set rather than "anything before a colon": continuation
// lines routinely contain colons (timestamps in a scan line, URLs in a see
// line), and treating those as new fields would truncate the paragraph they
// belong to. An unknown field is read as continuation text, which degrades to
// slightly-too-long prose rather than to silently lost output.
var topLevelKeys = map[string]bool{
	"pool": true, "state": true, "status": true, "action": true,
	"see": true, "scan": true, "scrub": true, "config": true,
	"errors": true, "checkpoint": true, "remove": true, "trim": true,
}

// fieldName returns the top-level field a line starts, if any.
//
// Indentation is not used to make this decision. zpool right-aligns its keys
// ("  pool:", " state:", "status:") and indents continuations, but whether the
// indent arrives as tabs or spaces varies with how the text was captured — so
// keying on it would make the parser depend on the transport rather than the
// format.
func fieldName(line string) (string, string, bool) {
	k, v, found := strings.Cut(strings.TrimSpace(line), ":")
	if !found || !topLevelKeys[k] {
		return "", "", false
	}
	return k, v, true
}

// parseSection returns the value of a top-level `key:` field, joining any
// continuation lines into one string.
func parseSection(status, key string) string {
	var (
		parts     []string
		capturing bool
	)
	for _, line := range strings.Split(status, "\n") {
		k, v, isField := fieldName(line)
		if !isField {
			if capturing {
				if t := strings.TrimSpace(line); t != "" {
					parts = append(parts, t)
				}
			}
			continue
		}
		if k == key {
			capturing = true
			if t := strings.TrimSpace(v); t != "" {
				parts = append(parts, t)
			}
			continue
		}
		capturing = false
	}
	return strings.Join(parts, " ")
}

// parseVdevs extracts the leaf devices from the `config:` block.
//
// A leaf is identified by its name being an absolute path — which is exactly
// what -LP guarantees for a device that is present. Container rows (the pool
// itself, raidz1-0, mirror-0, logs, cache, spares) never are, so this needs no
// list of container types to keep in step with OpenZFS.
//
// The tradeoff: a device with no resolvable path — one fully removed, which
// zpool then names by GUID — produces no row here. The pool's own `state:` line
// still reports DEGRADED in that case, so the condition is never silent; it just
// cannot be attributed to a specific drive. Naming a drive we cannot locate
// would be worse than not naming one.
func parseVdevs(status string) []Vdev {
	var (
		vdevs  []Vdev
		inCfg  bool
		fields []string
	)
	for _, line := range strings.Split(status, "\n") {
		trimmed := strings.TrimSpace(line)
		k, _, isField := fieldName(line)
		if !inCfg {
			if isField && k == "config" {
				inCfg = true
			}
			continue
		}
		// The config block ends at the next top-level field (`errors:`).
		if isField {
			break
		}
		if trimmed == "" || strings.HasPrefix(trimmed, "NAME") {
			continue
		}
		fields = strings.Fields(trimmed)
		if len(fields) < 2 || !strings.HasPrefix(fields[0], "/") {
			continue
		}
		state := strings.ToUpper(fields[1])
		// Spare-only states. A spare sits in the config block looking like a
		// member, but AVAIL is a healthy idle spare and INUSE trails free text
		// ("currently in use") where the counters would be. Reported as members
		// they grade `warning` and get counted as devices that are not ONLINE.
		if state == "AVAIL" || state == "INUSE" {
			continue
		}
		v := Vdev{Device: fields[0], State: state}
		if len(fields) >= 5 {
			v.Read = parseCount(fields[2])
			v.Write = parseCount(fields[3])
			v.Cksum = parseCount(fields[4])
			if len(fields) > 5 {
				v.Note = strings.Join(fields[5:], " ")
			}
		}
		vdevs = append(vdevs, v)
	}
	return vdevs
}

// parseCount reads an error counter. zpool abbreviates large values (1.2K), and
// a precise count is not what these are for — any non-zero reading means the
// same thing to a reader. An unparseable value yields 0 rather than failing the
// whole status parse.
func parseCount(s string) uint64 {
	if n, err := strconv.ParseUint(s, 10, 64); err == nil {
		return n
	}
	mult := map[byte]uint64{'K': 1_000, 'M': 1_000_000, 'G': 1_000_000_000}
	if len(s) > 1 {
		if m, ok := mult[s[len(s)-1]]; ok {
			if f, err := strconv.ParseFloat(s[:len(s)-1], 64); err == nil {
				return uint64(f * float64(m))
			}
		}
	}
	return 0
}
