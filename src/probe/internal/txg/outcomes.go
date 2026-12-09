package txg

import (
	"cmp"
	"slices"
	"sync"
	"time"
)

// Outcomes answers, for the asked txgs of a pool's current instance, which ones
// wrote and which committed idle. An asked txg in neither list is unknown.
type Outcomes struct {
	Pool    string   `json:"pool"`
	SinceMs int64    `json:"since_ms"`
	Written []Sample `json:"written"`
	Idle    []uint64 `json:"idle"`
}

// MaxOutcomeTxgs caps one lookup; it matches the txgs a pool retains.
const MaxOutcomeTxgs = defaultLedgerCapacity

// About 85 minutes of idle 5s txgs, or 17 at one per second under load.
const defaultLedgerCapacity = 1024

type committedTxg struct {
	Txg      uint64
	Birth    uint64
	Ndirty   uint64
	Nwritten uint64
	At       time.Time
}

type poolLedger struct {
	since   time.Time
	entries []committedTxg // ascending txg
}

// Ledger keeps every committed txg read off each pool's kstat, idle ones
// included, apart from the write-bearing Store so idle txgs never evict samples.
type Ledger struct {
	mu       sync.RWMutex
	capacity int
	pools    map[string]*poolLedger
}

func NewLedger(capacity int) *Ledger {
	if capacity <= 0 {
		capacity = defaultLedgerCapacity
	}
	return &Ledger{capacity: capacity, pools: map[string]*poolLedger{}}
}

// Record adds a read's complete committed rows. It reports broken, and starts the pool over, when the
// ring lacks the last recorded txg at the same birth: a pool imported under the same name, or an overflow.
func (l *Ledger) Record(pool string, rows []txgRow, now time.Time) (broken bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	p := l.pools[pool]
	if p != nil && len(p.entries) > 0 {
		anchor := p.entries[len(p.entries)-1]
		broken = !slices.ContainsFunc(rows, func(r txgRow) bool {
			return r.Complete && r.State == committed && r.Txg == anchor.Txg && r.Birth == anchor.Birth
		})
	}
	if p == nil || broken || len(p.entries) == 0 {
		p = &poolLedger{since: now}
		l.pools[pool] = p
	}
	for _, r := range rows {
		if !r.Complete || r.State != committed {
			continue
		}
		if n := len(p.entries); n > 0 && r.Txg <= p.entries[n-1].Txg {
			continue
		}
		p.entries = append(p.entries, committedTxg{Txg: r.Txg, Birth: r.Birth, Ndirty: r.Ndirty, Nwritten: r.Nwritten, At: now})
	}
	if over := len(p.entries) - l.capacity; over > 0 {
		p.entries = slices.Delete(p.entries, 0, over)
	}
	return broken
}

// Lookup answers only from the instance tracked since SinceMs: core must not
// apply it to a sync that began earlier.
func (l *Ledger) Lookup(pool string, txgs []uint64) Outcomes {
	out := Outcomes{Pool: pool, Written: []Sample{}, Idle: []uint64{}}
	l.mu.RLock()
	defer l.mu.RUnlock()
	p := l.pools[pool]
	if p == nil {
		return out
	}
	out.SinceMs = p.since.UnixMilli()
	for _, txg := range txgs {
		i, found := slices.BinarySearchFunc(p.entries, txg, func(e committedTxg, t uint64) int { return cmp.Compare(e.Txg, t) })
		if !found {
			continue
		}
		e := p.entries[i]
		if e.Nwritten == 0 {
			out.Idle = append(out.Idle, txg)
			continue
		}
		out.Written = append(out.Written, Sample{Pool: pool, Txg: e.Txg, Ndirty: e.Ndirty, Nwritten: e.Nwritten, At: e.At})
	}
	return out
}
