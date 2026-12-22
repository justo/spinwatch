package txg

import (
	"cmp"
	"slices"
	"sync"
	"time"
)

// Outcomes answers, for the asked syncs of a pool, which wrote and which committed idle. An asked
// txg in neither list is unknown.
type Outcomes struct {
	Pool    string   `json:"pool"`
	Written []Sample `json:"written"`
	Idle    []uint64 `json:"idle"`
}

// SyncStamp is an eBPF spa_sync entry: the txg and its CLOCK_MONOTONIC time (bpf_ktime_get_ns).
type SyncStamp struct {
	Txg  uint64
	Mono uint64
}

// MaxOutcomeTxgs caps one lookup; it matches the txgs a pool retains.
const MaxOutcomeTxgs = defaultLedgerCapacity

// About 85 minutes of idle 5s txgs, or 17 at one per second under load.
const defaultLedgerCapacity = 1024

// UNVALIDATED(#649): spa_sync's eBPF entry stamp falls inside its kstat row's sync window once the
// window is moved from RAW to MONOTONIC when read. If not, no sync matches and wakes stay unavailable.
// The slack covers NTP slew between sync and read; no same-name pool reaches the same txg within it.
const syncSlack = int64(time.Second)

type committedTxg struct {
	Txg      uint64
	Birth    uint64
	BirthMS  int64
	Ndirty   uint64
	Nwritten uint64
	syncFrom int64 // CLOCK_MONOTONIC ns
	syncTo   int64
	At       time.Time
}

// Ledger keeps every committed txg read off each pool's kstat, idle ones
// included, apart from the write-bearing Store so idle txgs never evict samples.
type Ledger struct {
	mu       sync.RWMutex
	capacity int
	pools    map[string][]committedTxg // ascending txg
}

func NewLedger(capacity int) *Ledger {
	if capacity <= 0 {
		capacity = defaultLedgerCapacity
	}
	return &Ledger{capacity: capacity, pools: map[string][]committedTxg{}}
}

// Record adds a read's complete committed rows. rawToMono is CLOCK_MONOTONIC minus the kstat's
// CLOCK_MONOTONIC_RAW at the read. The pool starts over when the ring lacks the last recorded txg
// at the same birth: a pool imported under the same name, or an overflow.
func (l *Ledger) Record(pool string, rows []txgRow, now time.Time, rawToMono int64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	entries := l.pools[pool]
	if n := len(entries); n > 0 && !slices.ContainsFunc(rows, func(r txgRow) bool {
		return r.Complete && r.State == committed && r.Txg == entries[n-1].Txg && r.Birth == entries[n-1].Birth
	}) {
		entries = nil
	}
	for _, r := range rows {
		if !r.Complete || r.State != committed || r.SyncEnd == 0 {
			continue
		}
		if n := len(entries); n > 0 && r.Txg <= entries[n-1].Txg {
			continue
		}
		entries = append(entries, committedTxg{
			Txg: r.Txg, Birth: r.Birth, BirthMS: r.BirthMS, Ndirty: r.Ndirty, Nwritten: r.Nwritten, At: now,
			syncFrom: int64(r.SyncStart) + rawToMono, syncTo: int64(r.SyncEnd) + rawToMono,
		})
	}
	if over := len(entries) - l.capacity; over > 0 {
		entries = slices.Delete(entries, 0, over)
	}
	l.pools[pool] = entries
}

// Lookup answers a sync only from the kstat row whose sync it is, so neither a same-name pool
// nor a wall-clock step can lend it another txg's outcome.
func (l *Ledger) Lookup(pool string, syncs []SyncStamp) Outcomes {
	out := Outcomes{Pool: pool, Written: []Sample{}, Idle: []uint64{}}
	l.mu.RLock()
	defer l.mu.RUnlock()
	entries := l.pools[pool]
	for _, stamp := range syncs {
		i, found := slices.BinarySearchFunc(entries, stamp.Txg, func(e committedTxg, t uint64) int { return cmp.Compare(e.Txg, t) })
		if !found {
			continue
		}
		e := entries[i]
		if mono := int64(stamp.Mono); mono < e.syncFrom-syncSlack || mono > e.syncTo+syncSlack {
			continue
		}
		if e.Nwritten == 0 {
			out.Idle = append(out.Idle, e.Txg)
			continue
		}
		out.Written = append(out.Written, Sample{Pool: pool, Txg: e.Txg, BirthMS: e.BirthMS, Ndirty: e.Ndirty, Nwritten: e.Nwritten, At: e.At})
	}
	return out
}
