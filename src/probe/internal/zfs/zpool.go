package zfs

import (
	"fmt"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// statusFn runs `zpool status -t <pool>` and returns its text output. Injectable
// so the sensor can be tested without a live pool.
type statusFn func(pool string) (string, error)

func zpoolStatus(pool string) (string, error) {
	out, err := hostcmd.ZpoolStatus(pool)
	return string(out), err
}

// PoolHealth runs `zpool status -t <pool>` and returns the pool's health state
// as zpool reports it (ONLINE, DEGRADED, FAULTED, OFFLINE, UNAVAIL, REMOVED).
// An error means the command failed or its output had no state line.
func PoolHealth(pool string) (string, error) {
	out, err := zpoolStatus(pool)
	if err != nil {
		return "", err
	}
	health, ok := parsePoolHealth(out)
	if !ok {
		return "", fmt.Errorf("no state line in zpool status output for pool %q", pool)
	}
	return health, nil
}

// parsePoolHealth extracts the pool health from the `state:` line of
// `zpool status` text. Pure (no exec), so it is unit-tested against captured
// output. ok is false when no state line is present (empty or error output).
func parsePoolHealth(status string) (health string, ok bool) {
	for _, line := range strings.Split(status, "\n") {
		if rest, found := strings.CutPrefix(strings.TrimSpace(line), "state:"); found {
			if h := strings.ToUpper(strings.TrimSpace(rest)); h != "" {
				return h, true
			}
		}
	}
	return "", false
}

// parseScanState inspects `zpool status` text and returns the maintenance kinds
// currently in progress. Pure (no exec), so it is unit-tested against captured
// output. Only *in-progress* work matches: a finished scrub reads "scrub
// repaired ..." and must not register, or every pool would look permanently
// busy after its last scrub.
//
// Only scrub, resilver and trim are verified against captured output from a
// real pool. rebuild, initialize and expand are matched from OpenZFS's
// documented wording and should be confirmed on live hardware before anything
// depends on them — an unmatched line yields no kind, which is the safe
// direction to be wrong in.
func parseScanState(status string) []Kind {
	var kinds []Kind
	seen := map[Kind]bool{}
	add := func(k Kind) {
		if !seen[k] {
			seen[k] = true
			kinds = append(kinds, k)
		}
	}
	for _, line := range strings.Split(status, "\n") {
		l := strings.ToLower(line)
		switch {
		case strings.Contains(l, "scrub in progress"):
			add(Scrub)
		case strings.Contains(l, "rebuild in progress"):
			add(Rebuild)
		case strings.Contains(l, "resilver in progress"), strings.Contains(l, "resilvering"):
			add(Resilver)
		case strings.Contains(l, "(trimming)"), strings.Contains(l, "trim in progress"):
			add(Trim)
		case strings.Contains(l, "(initializing)"), strings.Contains(l, "initialize in progress"):
			add(Initialize)
		case strings.Contains(l, "expansion in progress"):
			add(Expand)
		}
	}
	// A sequential resilver reports itself twice: "rebuild in progress" on the
	// scan line, and "(resilvering)" on each vdev being rebuilt. They are one
	// operation, so the more specific kind wins and the other is dropped —
	// otherwise every rebuild would also register as a healing resilver.
	if seen[Rebuild] && seen[Resilver] {
		filtered := kinds[:0]
		for _, k := range kinds {
			if k != Resilver {
				filtered = append(filtered, k)
			}
		}
		kinds = filtered
	}
	return kinds
}
