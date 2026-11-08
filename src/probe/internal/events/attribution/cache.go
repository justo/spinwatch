package attribution

import (
	"sync"
	"time"
)

// pidCache memoises per-PID attribution for a short window so a burst of events
// from one process doesn't re-read /proc on every event. Entries expire quickly
// because PIDs are reused; a stale hit only ever affects best-effort enrichment
// hints, never correctness of the wake itself.
const (
	pidCacheTTL     = 10 * time.Second
	pidCacheMaxSize = 1024
)

type cacheEntry struct {
	attr ProcessAttribution
	at   time.Time
}

type pidCache struct {
	mu      sync.Mutex
	entries map[int]cacheEntry
	now     func() time.Time
}

func newPidCache() *pidCache {
	return &pidCache{entries: make(map[int]cacheEntry), now: time.Now}
}

func (c *pidCache) get(pid int) (ProcessAttribution, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, cached := c.entries[pid]
	if !cached || c.now().Sub(entry.at) > pidCacheTTL {
		return ProcessAttribution{}, false
	}
	return entry.attr, true
}

func (c *pidCache) put(pid int, attr ProcessAttribution) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.entries) >= pidCacheMaxSize {
		// Drop expired entries first; if still full, reset rather than grow
		// unbounded. Capture is continuous, so a rare full reset is cheaper than
		// maintaining an LRU.
		for pid, entry := range c.entries {
			if c.now().Sub(entry.at) > pidCacheTTL {
				delete(c.entries, pid)
			}
		}
		if len(c.entries) >= pidCacheMaxSize {
			c.entries = make(map[int]cacheEntry)
		}
	}
	c.entries[pid] = cacheEntry{attr: attr, at: c.now()}
}

// update swaps an entry's attribution without restarting its TTL, so a hit that
// fills in a late container name cannot keep a pid's entry alive indefinitely.
func (c *pidCache) update(pid int, attr ProcessAttribution) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if entry, ok := c.entries[pid]; ok {
		c.entries[pid] = cacheEntry{attr: attr, at: entry.at}
	}
}
