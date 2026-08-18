// Package zfs detects ZFS pool maintenance activity (scrub, resilver, trim) —
// the tasks that spin drives up without any corresponding userspace file write,
// and so are invisible to the fanotify sensor. It is a self-contained sensor:
// activity.go holds the data model + store, zpool.go parses `zpool status`, and
// sensor.go is the polling loop.
package zfs

import (
	"sync"
	"time"
)

// Kind enumerates the maintenance tasks we detect.
type Kind string

const (
	Scrub    Kind = "scrub"
	Resilver Kind = "resilver"
	Trim     Kind = "trim"
	// Rebuild is a *sequential* resilver (`zpool replace -s`, and how dRAID
	// rebuilds). zpool reports it separately from a healing resilver, and the
	// two have different IO shapes, so they are not collapsed here.
	Rebuild Kind = "rebuild"
	// Initialize is `zpool initialize` writing to unallocated space.
	Initialize Kind = "initialize"
	// Expand is raidz expansion (OpenZFS 2.3+, which is the probe's floor).
	Expand Kind = "expand"
)

// Activity is a single observation that a maintenance task was running on a pool
// at time At. The sensor samples periodically, so a long-running scrub produces
// many Activity records; the web side collapses them by kind.
type Activity struct {
	Pool string    `json:"pool"`
	Kind Kind      `json:"kind"`
	At   time.Time `json:"at"`
}

// ActivityStore is a fixed-capacity circular buffer of Activity samples, safe
// for concurrent use — the sensor writes, the HTTP handler reads.
type ActivityStore struct {
	mu    sync.RWMutex
	items []Activity
	cap   int
	head  int
	count int
}

// NewActivityStore creates a store; capacity <= 0 uses a sensible default.
func NewActivityStore(capacity int) *ActivityStore {
	if capacity <= 0 {
		capacity = 4096
	}
	return &ActivityStore{items: make([]Activity, capacity), cap: capacity}
}

// Add records a sample, overwriting the oldest when full.
func (s *ActivityStore) Add(a Activity) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items[s.head] = a
	s.head = (s.head + 1) % s.cap
	if s.count < s.cap {
		s.count++
	}
}

// Query returns samples whose timestamp is within [lo, hi], newest first. An
// empty pool matches all pools.
func (s *ActivityStore) Query(pool string, lo, hi time.Time) []Activity {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Activity, 0)
	for i := 0; i < s.count; i++ {
		a := s.items[(s.head-1-i+s.cap)%s.cap]
		if a.At.Before(lo) || a.At.After(hi) {
			continue
		}
		if pool != "" && a.Pool != pool {
			continue
		}
		out = append(out, a)
	}
	return out
}
