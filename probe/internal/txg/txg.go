// Package txg detects ZFS transaction-group sync activity — the periodic flush
// of dirty (pending-write) data to disk. A txg sync spins a parked drive up to
// commit writes that fanotify already saw as the originating file op, but it can
// also fire seconds later than the write, after the drive has re-parked. When a
// wake has no userspace file event behind it, a committed txg that carried dirty
// data distinguishes "a pending write flush woke it" from "an external poll woke
// it" (which the journal sensor explains instead).
//
// Source is /proc/spl/kstat/zfs/<pool>/txgs, the SPL kstat ring of recent txgs.
// Its birth timestamps are monotonic (gethrtime), not wall-clock, so they can't
// be correlated to a wake time directly. This sensor sidesteps that by sampling
// the ring on a wall-clock cadence and stamping each newly-committed dirty txg
// with time.Now() — the same store+window-query shape as the zfs sensor.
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
	mu    sync.RWMutex
	items []Sample
	cap   int
	head  int
	count int
}

// NewStore creates a store; capacity <= 0 uses a sensible default.
func NewStore(capacity int) *Store {
	if capacity <= 0 {
		capacity = 4096
	}
	return &Store{items: make([]Sample, capacity), cap: capacity}
}

// Add records a sample, overwriting the oldest when full.
func (s *Store) Add(sample Sample) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.items[s.head] = sample
	s.head = (s.head + 1) % s.cap
	if s.count < s.cap {
		s.count++
	}
}

// Query returns samples whose timestamp is within [lo, hi], newest first. An
// empty pool matches all pools.
func (s *Store) Query(pool string, lo, hi time.Time) []Sample {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Sample, 0)
	for i := 0; i < s.count; i++ {
		sample := s.items[(s.head-1-i+s.cap)%s.cap]
		if sample.At.Before(lo) || sample.At.After(hi) {
			continue
		}
		if pool != "" && sample.Pool != pool {
			continue
		}
		out = append(out, sample)
	}
	return out
}
