package drives

import "sync"

// EPCCache holds each drive's EPC timers once read, keyed by serial (stable
// across reboots, unlike a kernel device name). No expiry: TrueNAS only
// rewrites these at boot or on disk.update (#226), never mid-process.
type EPCCache struct {
	mu   sync.Mutex
	byID map[string]EPCTimers
}

func NewEPCCache() *EPCCache {
	return &EPCCache{byID: make(map[string]EPCTimers)}
}

// TimersFor returns cached timers when known, else attempts one on-demand
// read only while state reports the drive already spinning (#238) — never
// the reason a standby drive wakes — and caches a success.
func (c *EPCCache) TimersFor(device, serial, state string, read EPCTimersFn) (EPCTimers, bool) {
	c.mu.Lock()
	timers, ok := c.byID[serial]
	c.mu.Unlock()
	if ok {
		return timers, true
	}
	if serial == "" || read == nil || !isSpinning(state) {
		return EPCTimers{}, false
	}

	timers, err := read(device)
	if err != nil {
		return EPCTimers{}, false
	}

	c.mu.Lock()
	c.byID[serial] = timers
	c.mu.Unlock()
	return timers, true
}
