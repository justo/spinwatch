//go:build 386 || amd64

package ebpf

import (
	"cmp"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"
)

// row is one entry of an inner buffer: per-CPU counts, or one exec record.
type row[K, V any] struct {
	key   K
	value V
}

// buffer is one inner hash of a stream.
type buffer[K, V any] interface {
	readAll() ([]row[K, V], error)
	deleteKeys(keys []K) error
}

// stream is one double-buffered aggregate: install puts a buffer into the outer map's slot.
type stream[K, V any] struct {
	name        Stream
	install     func(buffer[K, V]) error
	live, spare buffer[K, V]
	spareDirty  bool   // a read or delete failed; the spare must be emptied before it goes live
	through     uint64 // watermark of the last swap: events before it were delivered
	mono        func() uint64
}

// drain swaps the spare in and reads the old buffer, which the kernel has stopped writing once
// install returns. Its error says whether the swap was deferred (nothing lost) or rows were lost.
func (s *stream[K, V]) drain() ([]row[K, V], error) {
	if s.spareDirty {
		if err := emptyBuffer(s.spare); err != nil {
			return nil, fmt.Errorf("swap deferred, spare buffer not empty: %w", err)
		}
		s.spareDirty = false
	}
	before := s.mono()
	if err := s.install(s.spare); err != nil {
		return nil, fmt.Errorf("swap deferred: %w", err)
	}
	s.live, s.spare = s.spare, s.live
	s.through = before

	rows, err := s.spare.readAll()
	if err != nil {
		s.spareDirty = true
		return rows, fmt.Errorf("rows lost: %w", err)
	}
	if err := s.spare.deleteKeys(keysOf(rows)); err != nil {
		s.spareDirty = true
	}
	return rows, nil
}

func emptyBuffer[K, V any](b buffer[K, V]) error {
	rows, err := b.readAll()
	if err != nil {
		return err
	}
	return b.deleteKeys(keysOf(rows))
}

func keysOf[K, V any](rows []row[K, V]) []K {
	keys := make([]K, len(rows))
	for i, r := range rows {
		keys[i] = r.key
	}
	return keys
}

type perCPU = []spinwatchCounts

// collector is everything Drain does that needs no kernel: tests drive it with fake buffers.
// An optional unit's stream is nil while the unit is off.
type collector struct {
	mu         sync.Mutex
	closed     bool
	activity   *stream[spinwatchActivityKey, perCPU]
	diskReads  *stream[spinwatchDiskReadKey, perCPU]
	txgSyncs   *stream[spinwatchTxgKey, perCPU]
	execs      *stream[spinwatchExecKey, spinwatchExecRecord]
	transfers  *stream[spinwatchActivityKey, perCPU]
	txgWriters *stream[spinwatchTxgWriterKey, perCPU]

	counters  func() (calls, drops, skips []uint64, err error)
	devSample func() (uint32, error)
	stash     stashMap // nil while no unit is loaded
	decode    decoder
	mono      func() uint64
	now       func() time.Time

	prevCalls, prevDrops, prevSkips []uint64
	lossSince                       uint64 // monotonic time of the last counter read: where the next Dropped window starts
}

func (c *collector) drain() Snapshot {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.drainLocked(readAnchor(c.mono, c.now))
}

func (c *collector) drainLocked(at anchor) Snapshot {
	snap := Snapshot{
		At:      at.wall,
		Through: map[Stream]time.Time{},
		Dropped: map[Stream]uint64{},
		Errors:  map[Stream]error{},
	}
	if c.closed {
		return snap
	}
	dec := c.decode
	dec.at = at

	snap.Activity = drainInto(c.activity, &snap, at, dec.activity)
	snap.DiskReads = drainInto(c.diskReads, &snap, at, dec.diskRead)
	snap.TxgSyncs = drainInto(c.txgSyncs, &snap, at, dec.txgSync)
	snap.Transfers = drainInto(c.transfers, &snap, at, dec.transfer)
	snap.TxgWriters = drainInto(c.txgWriters, &snap, at, dec.txgWriter)
	// Take the exec watermark after the I/O streams so their newest rows can be enriched.
	snap.Execs = drainInto(c.execs, &snap, at, dec.exec)
	sortBy(snap.Activity, func(r Activity) time.Time { return r.First })
	sortBy(snap.DiskReads, func(r DiskRead) time.Time { return r.First })
	sortBy(snap.TxgSyncs, func(r TxgSync) time.Time { return r.At })
	sortBy(snap.Execs, func(r Exec) time.Time { return r.First })
	sortBy(snap.Transfers, func(r Transfer) time.Time { return r.First })
	sortBy(snap.TxgWriters, func(r TxgWriter) time.Time { return r.First })

	c.addLoss(&snap, at)
	if dev, err := c.devSample(); err == nil {
		snap.DevSample = devFromKernel(dev)
	}
	return snap
}

// addLoss fills HookCalls and Dropped from the kernel's counters and the stash sweep. Their window
// can run past Through into the next snapshot's rows (README, "Loss").
func (c *collector) addLoss(snap *Snapshot, at anchor) {
	readAt := c.mono()
	calls, drops, skips, err := c.counters()
	if err != nil {
		for s := range snap.Through {
			snap.Errors[s] = errors.Join(snap.Errors[s], fmt.Errorf("drop counters unreadable: %w", err))
		}
		return
	}
	lost := deltas[Drop](c.prevDrops, drops)
	if c.stash != nil {
		swept, err := sweepStash(c.stash, readAt)
		for d, n := range swept {
			lost[d] += n
		}
		if err != nil {
			for _, s := range []Stream{StreamBytes, StreamTxgWriters} {
				if _, on := snap.Through[s]; on {
					snap.Errors[s] = errors.Join(snap.Errors[s], fmt.Errorf("stash sweep: %w", err))
				}
			}
		}
	}
	snap.HookCalls = deltas[Hook](c.prevCalls, calls)
	snap.Drops = lost
	for drop, n := range lost {
		for _, s := range lostBy[drop] {
			if _, on := snap.Through[s]; on {
				snap.Dropped[s] += n
			}
		}
	}
	for hook, n := range deltas[Hook](c.prevSkips, skips) {
		lost[DropProgramSkipped] += n
		for _, s := range fedBy(hook) {
			if _, on := snap.Through[s]; on {
				snap.Dropped[s] += n
			}
		}
	}
	snap.DroppedSince, snap.DroppedUntil = at.wallOf(c.lossSince), at.wallOf(c.mono())
	c.prevCalls, c.prevDrops, c.prevSkips, c.lossSince = calls, drops, skips, readAt
}

func drainInto[K, V, T any](s *stream[K, V], snap *Snapshot, at anchor, decode func(K, V) (T, bool)) []T {
	if s == nil {
		return nil
	}
	rows, err := s.drain()
	snap.Through[s.name] = at.wallOf(s.through)
	if err != nil {
		snap.Errors[s.name] = err
	}
	out := make([]T, 0, len(rows))
	for _, r := range rows {
		if v, ok := decode(r.key, r.value); ok {
			out = append(out, v)
		}
	}
	return out
}

func sortBy[T any](rows []T, key func(T) time.Time) {
	slices.SortStableFunc(rows, func(a, b T) int { return cmp.Compare(key(a).UnixNano(), key(b).UnixNano()) })
}

// deltas subtracts the previous reading of monotonic counters; index i is the enum value.
func deltas[E ~uint32](prev, cur []uint64) map[E]uint64 {
	out := map[E]uint64{}
	for i, v := range cur {
		var p uint64
		if i < len(prev) {
			p = prev[i]
		}
		if v > p {
			out[E(i)] = v - p
		}
	}
	return out
}

// stashMaxAge is how long a stash entry may stay open before the sweep counts its call as lost.
const stashMaxAge = 10 * time.Minute

// stashMap is the kernel's zpl_calls as the sweep sees it.
type stashMap interface {
	entries() (map[uint32]spinwatchZplCall, error)
	remove(tid uint32) (removed bool, err error)
}

// sweepStash retires entries open longer than stashMaxAge: their return was missed and their
// thread never entered ZPL again (it may have exited), so nothing in the kernel counts them.
func sweepStash(s stashMap, now uint64) (map[Drop]uint64, error) {
	entries, err := s.entries()
	lost := map[Drop]uint64{}
	for tid, call := range entries {
		if call.StartNs > now || now-call.StartNs < uint64(stashMaxAge) {
			continue
		}
		removed, rerr := s.remove(tid)
		if rerr != nil {
			err = errors.Join(err, rerr)
		}
		if removed {
			lost[unpairedDrop(Hook(call.Hook))]++
		}
	}
	return lost, err
}

// unpairedDrop mirrors unpaired() in the C: whose loss a call that never met its return is.
func unpairedDrop(h Hook) Drop {
	if h == HookRead || h == HookWrite {
		return DropRWCallUnpaired
	}
	return DropMetaCallUnpaired
}
