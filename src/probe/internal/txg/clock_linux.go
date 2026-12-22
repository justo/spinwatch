package txg

import (
	"time"

	"golang.org/x/sys/unix"
)

func sampleClock() (time.Time, uint64) {
	var before, after unix.Timespec
	if unix.ClockGettime(unix.CLOCK_MONOTONIC, &before) != nil {
		return time.Now(), 0
	}
	wall := time.Now()
	if unix.ClockGettime(unix.CLOCK_MONOTONIC, &after) != nil {
		return wall, 0
	}
	return wall, uint64(before.Nano() + (after.Nano()-before.Nano())/2)
}
