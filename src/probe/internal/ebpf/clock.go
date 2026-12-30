package ebpf

import (
	"math"
	"time"
)

// anchor pairs a CLOCK_MONOTONIC reading (bpf_ktime_get_ns's clock) with the wall time at the same instant.
type anchor struct {
	mono uint64
	wall time.Time
}

const (
	anchorBracket = 100 * time.Microsecond
	anchorTries   = 5
)

// readAnchor brackets one wall reading between two monotonic ones and keeps their midpoint. It reads
// again after losing the CPU inside the bracket, which would otherwise look like a wall-clock step.
func readAnchor(mono func() uint64, now func() time.Time) anchor {
	var best anchor
	narrowest := uint64(math.MaxUint64)
	for range anchorTries {
		before := mono()
		wall := now()
		width := mono() - before
		if width < narrowest {
			narrowest, best = width, anchor{mono: before + width/2, wall: wall}
		}
		if narrowest <= uint64(anchorBracket) {
			break
		}
	}
	return best
}

// wallOf converts a kernel event time to wall time. The result keeps the anchor's Go monotonic
// reading, so comparing it with time.Now() in this process ignores wall-clock steps.
func (a anchor) wallOf(mono uint64) time.Time {
	if mono == 0 {
		return time.Time{}
	}
	return a.wall.Add(-time.Duration(int64(a.mono) - int64(mono)))
}
