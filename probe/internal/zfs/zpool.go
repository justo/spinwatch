package zfs

import (
	"strings"

	"github.com/justo/spinwatch/probe/internal/hostcmd"
)

// statusFn runs `zpool status -t <pool>` and returns its text output. Injectable
// so the sensor can be tested without a live pool.
type statusFn func(pool string) (string, error)

func zpoolStatus(pool string) (string, error) {
	out, err := hostcmd.ZpoolStatus(pool)
	return string(out), err
}

// parseScanState inspects `zpool status -t` text and returns the maintenance
// kinds currently in progress. Pure (no exec), so it is unit-tested against
// captured output. A finished scrub ("scrub repaired ...") does not match.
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
		case strings.Contains(l, "resilver in progress"), strings.Contains(l, "resilvering"):
			add(Resilver)
		case strings.Contains(l, "(trimming)"), strings.Contains(l, "trim in progress"):
			add(Trim)
		}
	}
	return kinds
}
