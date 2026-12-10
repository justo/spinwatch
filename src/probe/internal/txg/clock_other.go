//go:build !linux

package txg

import "time"

func sampleClock() (time.Time, uint64) { return time.Now(), 0 }
