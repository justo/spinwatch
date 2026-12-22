package ebpf

import (
	"time"
)

// anchor pairs a CLOCK_MONOTONIC reading (bpf_ktime_get_ns's clock) with the wall time at the same instant.
type anchor struct {
	mono uint64
	wall time.Time
}

// readAnchor brackets one wall reading between two monotonic ones and keeps their midpoint.
func readAnchor(mono func() uint64, now func() time.Time) anchor {
	before := mono()
	wall := now()
	after := mono()
	return anchor{mono: before + (after-before)/2, wall: wall}
}

// wallOf converts a kernel event time to wall time. The result keeps the anchor's Go monotonic
// reading, so comparing it with time.Now() in this process ignores wall-clock steps.
func (a anchor) wallOf(mono uint64) time.Time {
	if mono == 0 {
		return time.Time{}
	}
	return a.wall.Add(-time.Duration(int64(a.mono) - int64(mono)))
}
