// Package zfs detects ZFS pool maintenance activity (scrub, resilver, trim):
// the tasks that spin drives up without any corresponding userspace file write,
// and so are invisible to file-activity capture.
package zfs

import (
	"slices"
	"sync"
	"time"
)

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
	mu       sync.RWMutex
	items    []Activity
	capacity int
	head     int
	count    int
}

const defaultActivityCapacity = 4096

func NewActivityStore(capacity int) *ActivityStore {
	if capacity <= 0 {
		capacity = defaultActivityCapacity
	}
	return &ActivityStore{items: make([]Activity, capacity), capacity: capacity}
}

// Add records a sample, overwriting the oldest when full.
func (s *ActivityStore) Add(activity Activity) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items[s.head] = activity
	s.head = (s.head + 1) % s.capacity
	if s.count < s.capacity {
		s.count++
	}
}

// Query returns samples timestamped within [from, to], newest first. An empty
// pool matches all pools.
func (s *ActivityStore) Query(pool string, from, to time.Time) []Activity {
	s.mu.RLock()
	defer s.mu.RUnlock()
	matches := make([]Activity, 0)
	for age := range s.count {
		activity := s.items[(s.head-1-age+s.capacity)%s.capacity]
		if activity.At.Before(from) || activity.At.After(to) {
			continue
		}
		if pool != "" && activity.Pool != pool {
			continue
		}
		matches = append(matches, activity)
	}
	// The zevent follower adds back-dated samples, so insertion order is not time order.
	slices.SortStableFunc(matches, func(a, b Activity) int { return b.At.Compare(a.At) })
	return matches
}
