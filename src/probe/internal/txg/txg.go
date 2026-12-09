// Package txg samples /proc/spl/kstat/zfs/<pool>/txgs for committed txgs that
// wrote, stamped with wall-clock time; see the internal/txg/ row in AGENTS.md.
package txg

import (
	"sync"
	"time"
)

// Sample records that a transaction group wrote to a pool at wall-clock time At.
// Only committed txgs with Nwritten > 0 are recorded; Ndirty is 0 for a sync task
// such as a snapshot, which still writes (#542).
type Sample struct {
	Pool     string    `json:"pool"`
	Txg      uint64    `json:"txg"`
	Ndirty   uint64    `json:"ndirty"`   // bytes of dirty data the txg flushed
	Nwritten uint64    `json:"nwritten"` // bytes written committing it
	At       time.Time `json:"at"`
}

// Coverage says every committed txg in (AfterTxg, ThroughTxg] was read off the
// kstat, so one in that range with no Sample wrote nothing.
type Coverage struct {
	Pool       string `json:"pool"`
	AfterTxg   uint64 `json:"after_txg"`
	ThroughTxg uint64 `json:"through_txg"`
}

// Store is a fixed-capacity circular buffer of Samples, safe for concurrent use:
// the sensor writes, the HTTP handler reads. Mirrors zfs.ActivityStore.
type Store struct {
	mu       sync.RWMutex
	items    []Sample
	capacity int
	head     int
	count    int
	covered  map[string]Coverage
}

const defaultCapacity = 4096

func NewStore(capacity int) *Store {
	if capacity <= 0 {
		capacity = defaultCapacity
	}
	return &Store{items: make([]Sample, capacity), capacity: capacity, covered: map[string]Coverage{}}
}

// Add records a sample, overwriting the oldest when full.
func (s *Store) Add(sample Sample) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.count == s.capacity {
		s.uncover(s.items[s.head])
	}
	s.items[s.head] = sample
	s.head = (s.head + 1) % s.capacity
	if s.count < s.capacity {
		s.count++
	}
}

// An evicted sample can no longer be served, so its txg and those before it stop being covered.
func (s *Store) uncover(evicted Sample) {
	c, ok := s.covered[evicted.Pool]
	if !ok || c.AfterTxg >= evicted.Txg {
		return
	}
	c.AfterTxg = evicted.Txg
	c.ThroughTxg = max(c.ThroughTxg, c.AfterTxg)
	s.covered[evicted.Pool] = c
}

// Cover moves a pool's coverage through `through`. Unless extend, it restarts
// empty there: nothing up to it is known.
func (s *Store) Cover(pool string, through uint64, extend bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.covered[pool]
	if !extend || !ok {
		c = Coverage{Pool: pool, AfterTxg: through}
	}
	c.ThroughTxg = through
	s.covered[pool] = c
}

func (s *Store) Coverage(pool string) Coverage {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if c, ok := s.covered[pool]; ok {
		return c
	}
	return Coverage{Pool: pool}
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
