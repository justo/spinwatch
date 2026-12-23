package iocapture

import (
	"cmp"
	"crypto/rand"
	"slices"
	"sort"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
)

// Process is immutable once published. Rows across drains may share it.
type Process struct {
	PID            uint32  `json:"pid"`
	Start          string  `json:"start"`
	Comm           string  `json:"comm"`
	CgroupID       string  `json:"cgroup_id,omitempty"`
	CgroupPath     string  `json:"cgroup_path,omitempty"`
	ContainerID    string  `json:"container_id,omitempty"`
	Container      string  `json:"container,omitempty"`
	ContainerImage string  `json:"container_image,omitempty"`
	ComposeProject string  `json:"compose_project,omitempty"`
	ComposeService string  `json:"compose_service,omitempty"`
	Cmdline        string  `json:"cmdline,omitempty"`
	ParentCommand  string  `json:"parent_command,omitempty"`
	UserID         *uint32 `json:"user_id,omitempty"`
	KernelThread   bool    `json:"kernel_thread,omitempty"`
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
	Pool   string      `json:"pool,omitempty"`
	Reason string      `json:"reason,omitempty"`
}

type Feed struct {
	Rows             []Row  `json:"rows"`
	NextSeq          uint64 `json:"next_seq"`
	CursorReset      bool   `json:"cursor_reset,omitempty"`
	Generation       string `json:"generation,omitempty"`
	Dropped          uint64 `json:"dropped"`
	FromMS           int64  `json:"from_ms"`
	ThroughMS        int64  `json:"through_ms"`
	WritersSettledMS int64  `json:"writers_settled_ms,omitempty"`
	Gaps             []Gap  `json:"gaps"`
}

const (
	feedCapacity = 65536
	feedAge      = 25 * time.Hour
	gapCapacity  = 1024
)

type sequencedRow struct {
	row Row
	seq uint64
}

type feedRows struct {
	rows         []sequencedRow
	first, count int
}

func (r *feedRows) at(i int) sequencedRow {
	return r.rows[(r.first+i)%len(r.rows)]
}

func (r *feedRows) removeOldest() sequencedRow {
	old := r.rows[r.first]
	r.rows[r.first] = sequencedRow{}
	r.first = (r.first + 1) % len(r.rows)
	r.count--
	return old
}

func (r *feedRows) append(row sequencedRow) {
	r.rows[(r.first+r.count)%len(r.rows)] = row
	r.count++
}

type feedBuffer struct {
	mu                sync.RWMutex
	baseline, writers feedRows
	next, cursorFloor uint64
	generation        string
	dropped           uint64
	served            uint64 // cursor /io/drain last served; 0 until the first one
	from, through     int64
	gaps, writerGaps  []Gap
	writerGapThrough  int64
	writersSettled    int64
}

func newFeed(capacity int, now time.Time) *feedBuffer {
	// A fresh process starts beyond its predecessor's usual cursor range, still within JS integer precision.
	seed := uint64(now.UnixMicro())
	return &feedBuffer{
		baseline:    feedRows{rows: make([]sequencedRow, capacity)},
		next:        seed,
		cursorFloor: seed,
		generation:  rand.Text(),
	}
}

func (b *feedBuffer) record(rows []Row, from, through, cutoff int64, gaps []Gap, dropped uint64, reset bool) {
	b.mu.Lock()
	defer b.mu.Unlock()

	if reset {
		b.dropped += uint64(b.unserved())
		for _, r := range []*feedRows{&b.baseline, &b.writers} {
			clear(r.rows)
			r.first, r.count = 0, 0
		}
		b.from, b.through, b.gaps, b.writerGaps, b.writerGapThrough, b.writersSettled = 0, 0, nil, nil, 0, 0
		b.next++
		b.cursorFloor = b.next
		b.generation = rand.Text()
	}
	if b.from == 0 {
		b.from = from
	}
	b.through = max(b.through, through)
	b.dropped += dropped
	b.from = max(b.from, cutoff)
	for b.baseline.count > 0 && b.baseline.at(0).row.LastMS < cutoff {
		b.cursorFloor = b.baseline.removeOldest().seq
	}
	for b.writers.count > 0 && b.writers.at(0).row.LastMS < cutoff {
		b.writers.removeOldest()
	}
	for _, row := range rows {
		if row.LastMS < cutoff {
			continue
		}
		r := &b.baseline
		if row.Kind == "txg_writer" {
			r = &b.writers
			if r.rows == nil {
				r.rows = make([]sequencedRow, len(b.baseline.rows))
			}
		}
		if r.count == len(r.rows) {
			evicted := r.removeOldest()
			if r == &b.writers {
				// Every older writer row went with it, whatever TXG it was for.
				b.writerGapThrough = max(b.writerGapThrough, evicted.row.LastMS)
			} else {
				b.from = max(b.from, evicted.row.LastMS+1)
				b.cursorFloor = evicted.seq
			}
			// The feed is also the wake-query window, so it can be full in steady state.
			if b.served > 0 && evicted.seq > b.served {
				b.dropped++
			}
		}
		b.next++
		r.append(sequencedRow{row: row, seq: b.next})
	}

	for _, gap := range gaps {
		if gap.Stream == ebpf.StreamTxgWriters {
			b.writerGaps = append(b.writerGaps, gap)
		} else {
			b.gaps = append(b.gaps, gap)
		}
	}
	b.gaps, b.from = retainGaps(b.gaps, b.from)
	// Forgotten writer gaps become one conservative writer-only interval.
	writerFrom := max(b.from, b.writerGapThrough+1)
	b.writerGaps, writerFrom = retainGaps(b.writerGaps, writerFrom)
	b.writerGapThrough = writerFrom - 1
}

// settleWriters publishes the probe's writer watermark. Call it after the rows it covers are recorded.
func (b *feedBuffer) settleWriters(ms int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.writersSettled = ms
}

func (b *feedBuffer) unserved() int {
	rows := 0
	for _, r := range []*feedRows{&b.baseline, &b.writers} {
		rows += r.count - sort.Search(r.count, func(i int) bool { return r.at(i).seq > b.served })
	}
	return rows
}

func (b *feedBuffer) backlog() FeedBacklog {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return FeedBacklog{NextSeq: b.next, Dropped: b.dropped, Waiting: b.unserved()}
}

func compareGaps(a, b Gap) int {
	return cmp.Or(cmp.Compare(a.FromMS, b.FromMS), cmp.Compare(a.Stream, b.Stream),
		cmp.Compare(a.Reason, b.Reason), cmp.Compare(a.Pool, b.Pool))
}

func retainGaps(gaps []Gap, from int64) ([]Gap, int64) {
	slices.SortFunc(gaps, compareGaps)
	merged := gaps[:0]
	type gapKind struct {
		stream ebpf.Stream
		reason string
		pool   string
	}
	lastByKind := map[gapKind]int{}
	for _, gap := range gaps {
		if gap.ToMS < from {
			continue
		}
		kind := gapKind{gap.Stream, gap.Reason, gap.Pool}
		if last, ok := lastByKind[kind]; ok && gap.FromMS <= merged[last].ToMS+1 {
			merged[last].ToMS = max(merged[last].ToMS, gap.ToMS)
		} else {
			lastByKind[kind] = len(merged)
			merged = append(merged, gap)
		}
	}
	if excess := len(merged) - gapCapacity; excess > 0 {
		// Expire by end time so a long overlapping gap cannot remove newer history.
		ends := make([]int64, len(merged))
		for i, gap := range merged {
			ends[i] = gap.ToMS
		}
		slices.Sort(ends)
		from = max(from, ends[excess-1]+1)
		merged = slices.DeleteFunc(merged, func(gap Gap) bool { return gap.ToMS < from })
	}
	clear(gaps[len(merged):])
	return merged, from
}

func (b *feedBuffer) read(since uint64, bounds *Gap, cutoff int64, excluded map[string]bool, writerBounds ...Gap) Feed {
	if b == nil {
		return Feed{Rows: []Row{}, Gaps: []Gap{}}
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.readLocked(since, bounds, cutoff, excluded, writerBounds...)
}

// drain is read plus the served cursor, under one lock: a row recorded in between would evict rows already
// in the response and count them as dropped.
func (b *feedBuffer) drain(since uint64, cutoff int64, excluded map[string]bool) Feed {
	if b == nil {
		return Feed{Rows: []Row{}, Gaps: []Gap{}}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	out := b.readLocked(since, nil, cutoff, excluded)
	b.served = out.NextSeq
	return out
}

// prime acknowledges the backlog without copying it. A concurrent record
// must either be acknowledged here or returned by the next drain.
func (b *feedBuffer) prime(cutoff int64) Feed {
	if b == nil {
		return Feed{Rows: []Row{}, Gaps: []Gap{}}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.served = b.next
	return b.metadataLocked(cutoff)
}

func (b *feedBuffer) metadataLocked(cutoff int64) Feed {
	out := Feed{Rows: []Row{}, Gaps: []Gap{}}
	out.NextSeq, out.Dropped, out.WritersSettledMS = b.next, b.dropped, b.writersSettled
	out.Generation = b.generation
	from := max(b.from, cutoff)
	if b.from > 0 && from <= b.through {
		out.FromMS, out.ThroughMS = from, b.through
	}
	return out
}

func (b *feedBuffer) readLocked(since uint64, bounds *Gap, cutoff int64, excluded map[string]bool, writerBounds ...Gap) Feed {
	out := b.metadataLocked(cutoff)
	from := max(b.from, cutoff)
	for _, gap := range b.gaps {
		if gap.ToMS >= from && !excluded[gap.Pool] {
			gap.FromMS = max(gap.FromMS, from)
			out.Gaps = append(out.Gaps, gap)
		}
	}
	if b.writerGapThrough > 0 && b.writerGapThrough >= from {
		out.Gaps = append(out.Gaps, Gap{FromMS: from, ToMS: b.writerGapThrough, Stream: ebpf.StreamTxgWriters})
	}
	writerFrom := max(from, b.writerGapThrough+1)
	for _, gap := range b.writerGaps {
		if gap.ToMS >= writerFrom && !excluded[gap.Pool] {
			gap.FromMS = max(gap.FromMS, writerFrom)
			out.Gaps = append(out.Gaps, gap)
		}
	}
	slices.SortFunc(out.Gaps, compareGaps)

	if bounds == nil && since != 0 && (since < b.cursorFloor || since > b.next) {
		out.CursorReset = true
		since = 0
	}
	i := sort.Search(b.baseline.count, func(i int) bool { return b.baseline.at(i).seq > since })
	j := sort.Search(b.writers.count, func(j int) bool { return b.writers.at(j).seq > since })
	for i < b.baseline.count || j < b.writers.count {
		window := bounds
		var row Row
		if j == b.writers.count || i < b.baseline.count && b.baseline.at(i).seq < b.writers.at(j).seq {
			row = b.baseline.at(i).row
			i++
		} else {
			row = b.writers.at(j).row
			j++
			if len(writerBounds) > 0 {
				window = &writerBounds[0]
			}
		}
		if excluded[row.Pool] || row.LastMS < cutoff || window != nil && (row.LastMS < window.FromMS || row.FirstMS > window.ToMS) {
			continue
		}
		out.Rows = append(out.Rows, row)
	}
	return out
}
