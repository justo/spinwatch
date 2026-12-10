package iocapture

import (
	"cmp"
	"slices"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
)

type Process struct {
	PID          uint32 `json:"pid"`
	Start        string `json:"start"`
	Comm         string `json:"comm"`
	CgroupID     string `json:"cgroup_id,omitempty"`
	CgroupPath   string `json:"cgroup_path,omitempty"`
	ContainerID  string `json:"container_id,omitempty"`
	Container    string `json:"container,omitempty"`
	Cmdline      string `json:"cmdline,omitempty"`
	KernelThread bool   `json:"kernel_thread,omitempty"`
}

type Row struct {
	Kind     string   `json:"kind"`
	Pool     string   `json:"pool"`
	Dataset  string   `json:"dataset,omitempty"`
	FirstMS  int64    `json:"first_ms"`
	LastMS   int64    `json:"last_ms"`
	Proc     *Process `json:"proc,omitempty"`
	Op       string   `json:"op,omitempty"`
	Txg      uint64   `json:"txg,omitempty"`
	MonoUS   uint64   `json:"mono_us,omitempty"` // txg_sync only: spa_sync's CLOCK_MONOTONIC entry
	Verified *bool    `json:"verified,omitempty"`
	Count    uint64   `json:"count,omitempty"`
}

type Gap struct {
	FromMS int64       `json:"from_ms"`
	ToMS   int64       `json:"to_ms"`
	Stream ebpf.Stream `json:"stream,omitempty"`
}

type Feed struct {
	Rows        []Row  `json:"rows"`
	NextSeq     uint64 `json:"next_seq"`
	CursorReset bool   `json:"cursor_reset,omitempty"`
	Dropped     uint64 `json:"dropped"`
	FromMS      int64  `json:"from_ms"`
	ThroughMS   int64  `json:"through_ms"`
	Gaps        []Gap  `json:"gaps"`
}

const (
	feedCapacity = 65536
	feedAge      = 25 * time.Hour
	gapCapacity  = 1024
)

type feedBuffer struct {
	mu            sync.RWMutex
	rows          []Row
	first, count  int
	next          uint64
	dropped       uint64
	from, through int64
	gaps          []Gap
}

func newFeed(capacity int, now time.Time) *feedBuffer {
	// A fresh process starts beyond its predecessor's usual cursor range, still within JS integer precision.
	return &feedBuffer{rows: make([]Row, capacity), next: uint64(now.UnixMicro())}
}

func (b *feedBuffer) record(rows []Row, from, through, cutoff int64, gaps []Gap, dropped uint64, reset bool) {
	b.mu.Lock()
	defer b.mu.Unlock()

	if reset {
		clear(b.rows)
		b.dropped += uint64(b.count)
		b.first, b.count = 0, 0
		b.from, b.through, b.gaps = 0, 0, nil
		b.next++
	}
	if b.from == 0 {
		b.from = from
	}
	b.through = max(b.through, through)
	b.dropped += dropped
	b.from = max(b.from, cutoff)
	for b.count > 0 && b.rows[b.first].LastMS < cutoff {
		b.removeOldest()
	}
	for _, row := range rows {
		if row.LastMS < cutoff {
			continue
		}
		if b.count == len(b.rows) {
			b.from = max(b.from, b.rows[b.first].LastMS+1)
			b.removeOldest()
			b.dropped++
		}
		b.rows[(b.first+b.count)%len(b.rows)] = row
		b.count++
		b.next++
	}

	b.gaps = append(b.gaps, gaps...)
	slices.SortFunc(b.gaps, func(a, b Gap) int {
		if order := cmp.Compare(a.FromMS, b.FromMS); order != 0 {
			return order
		}
		return cmp.Compare(a.Stream, b.Stream)
	})
	merged := b.gaps[:0]
	lastByStream := map[ebpf.Stream]int{}
	for _, gap := range b.gaps {
		if gap.ToMS < b.from {
			continue
		}
		if last, ok := lastByStream[gap.Stream]; ok && gap.FromMS <= merged[last].ToMS+1 {
			merged[last].ToMS = max(merged[last].ToMS, gap.ToMS)
		} else {
			lastByStream[gap.Stream] = len(merged)
			merged = append(merged, gap)
		}
	}
	if excess := len(merged) - gapCapacity; excess > 0 {
		// Forget the gaps that end first, not those that start first: a long gap on one stream
		// would otherwise move the boundary to its end and discard nearly all coverage.
		ends := make([]int64, len(merged))
		for i, gap := range merged {
			ends[i] = gap.ToMS
		}
		slices.Sort(ends)
		b.from = max(b.from, ends[excess-1]+1)
		merged = slices.DeleteFunc(merged, func(gap Gap) bool { return gap.ToMS < b.from })
	}
	b.gaps = merged
}

func (b *feedBuffer) removeOldest() {
	b.rows[b.first] = Row{}
	b.first = (b.first + 1) % len(b.rows)
	b.count--
}

func (b *feedBuffer) read(since uint64, bounds *Gap, cutoff int64, excluded map[string]bool) Feed {
	out := Feed{Rows: []Row{}, Gaps: []Gap{}}
	if b == nil {
		return out
	}
	b.mu.RLock()
	defer b.mu.RUnlock()

	out.NextSeq, out.Dropped = b.next, b.dropped
	from := max(b.from, cutoff)
	if b.from > 0 && from <= b.through {
		out.FromMS, out.ThroughMS = from, b.through
	}
	for _, gap := range b.gaps {
		if gap.ToMS >= from {
			gap.FromMS = max(gap.FromMS, from)
			out.Gaps = append(out.Gaps, gap)
		}
	}
	// Row sequences are implicit: the retained rows are a contiguous suffix.
	precedingSeq := b.next - uint64(b.count)
	offset := 0
	if bounds == nil && since != 0 && (since < precedingSeq || since > b.next) {
		out.CursorReset = true
		since = precedingSeq
	}
	if bounds == nil && since > precedingSeq {
		offset = int(since - precedingSeq)
	}
	for i := offset; i < b.count; i++ {
		row := b.rows[(b.first+i)%len(b.rows)]
		if excluded[row.Pool] || row.LastMS < cutoff || bounds != nil && (row.LastMS < bounds.FromMS || row.FirstMS > bounds.ToMS) {
			continue
		}
		out.Rows = append(out.Rows, row)
	}
	return out
}
