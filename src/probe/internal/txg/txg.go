// Package txg detects ZFS transaction-group sync activity — the periodic flush
// of dirty (pending-write) data to disk. A txg sync can fire seconds after the
// write that fanotify already saw, once the drive has re-parked, so when a wake
// has no userspace file event behind it a committed txg that carried dirty data
// distinguishes "a pending write flush woke it" from "an external poll woke it"
// (which the journal sensor explains instead).
//
// Source is /proc/spl/kstat/zfs/<pool>/txgs, the SPL kstat ring of recent txgs.
// Its birth timestamps are monotonic (gethrtime), not wall-clock, so they cannot
// be correlated to a wake time directly; this sensor sidesteps that by sampling
// the ring on a wall-clock cadence and stamping each newly-committed dirty txg
// with time.Now().
package txg

import (
	"sync"
	"time"
)

// Sample records that a transaction group committed dirty data on a pool at
// wall-clock time At. Only committed txgs with Ndirty > 0 are recorded — a clean
// txg flushes nothing and cannot be the cause of a wake.
type Sample struct {
	Pool     string    `json:"pool"`
	Txg      uint64    `json:"txg"`
	Ndirty   uint64    `json:"ndirty"`   // bytes of dirty data the txg flushed
	Nwritten uint64    `json:"nwritten"` // bytes written committing it
	At       time.Time `json:"at"`
}

// Store is a fixed-capacity circular buffer of Samples, safe for concurrent use:
// the sensor writes, the HTTP handler reads. Mirrors zfs.ActivityStore.
type Store struct {
	mu       sync.RWMutex
	items    []Sample
	capacity int
	head     int
	count    int
}

const defaultCapacity = 4096

func NewStore(capacity int) *Store {
	if capacity <= 0 {
		capacity = defaultCapacity
	}
	return &Store{items: make([]Sample, capacity), capacity: capacity}
}

// Add records a sample, overwriting the oldest when full.
func (s *Store) Add(sample Sample) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items[s.head] = sample
	s.head = (s.head + 1) % s.capacity
	if s.count < s.capacity {
		s.count++
	}
}

// Query returns samples timestamped within [from, to], newest first. An empty
// pool matches all pools.
func (s *Store) Query(pool string, from, to time.Time) []Sample {
	s.mu.RLock()
	defer s.mu.RUnlock()
	matches := make([]Sample, 0)
	for age := range s.count {
		sample := s.items[(s.head-1-age+s.capacity)%s.capacity]
		if sample.At.Before(from) || sample.At.After(to) {
			continue
		}
		if pool != "" && sample.Pool != pool {
			continue
		}
		matches = append(matches, sample)
	}
	return matches
}
