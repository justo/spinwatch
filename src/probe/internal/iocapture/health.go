package iocapture

import (
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
)

// healthCapacity is about ten minutes of summaries at the collector's one-second drain.
const healthCapacity = 600

type HookHealth struct {
	Hook  string         `json:"hook"`
	State ebpf.HookState `json:"state"`
}

type StreamHealth struct {
	Rows     int    `json:"rows"`
	Capacity int    `json:"capacity"`
	Error    string `json:"error,omitempty"`
}

type WriterHealth struct {
	State      ebpf.WriterState `json:"state"`
	Unverified int              `json:"unverified,omitempty"` // rows outside their pool's sync window
	SettledMS  int64            `json:"settled_ms,omitempty"`
}

// FeedBacklog is the feed after a drain; Waiting counts rows past the last cursor /io/drain served.
type FeedBacklog struct {
	NextSeq uint64 `json:"next_seq"`
	Dropped uint64 `json:"dropped"`
	Waiting int    `json:"waiting"`
}

type DrainSummary struct {
	Seq        uint64                       `json:"seq"`
	AtMS       int64                        `json:"at_ms"`
	DurationUS int64                        `json:"duration_us"`
	HookCalls  map[string]uint64            `json:"hook_calls"`
	Streams    map[ebpf.Stream]StreamHealth `json:"streams"`
	Drops      map[string]uint64            `json:"drops"`
	Writers    WriterHealth                 `json:"writers"`
	Feed       FeedBacklog                  `json:"feed"`
}

// Health is GET /io/health. Reset means Summaries is the whole ring, replacing what the caller holds.
type Health struct {
	Backend   string         `json:"backend"`
	Reason    string         `json:"reason,omitempty"`
	Hooks     []HookHealth   `json:"hooks"`
	Summaries []DrainSummary `json:"summaries"`
	NextSeq   uint64         `json:"next_seq"`
	Reset     bool           `json:"reset,omitempty"`
}

func summarize(snapshot ebpf.Snapshot, writers ebpf.WriterState, took time.Duration) DrainSummary {
	s := DrainSummary{
		AtMS:       snapshot.At.UnixMilli(),
		DurationUS: took.Microseconds(),
		HookCalls:  map[string]uint64{},
		Streams:    map[ebpf.Stream]StreamHealth{},
		Drops:      map[string]uint64{},
		Writers:    WriterHealth{State: writers},
	}
	for _, w := range snapshot.TxgWriters {
		if !w.Verified {
			s.Writers.Unverified++
		}
	}
	for hook, n := range snapshot.HookCalls {
		s.HookCalls[hook.String()] = n
	}
	for drop, n := range snapshot.Drops {
		s.Drops[drop.String()] = n
	}
	rows := map[ebpf.Stream]int{
		ebpf.StreamActivity: len(snapshot.Activity), ebpf.StreamDiskReads: len(snapshot.DiskReads),
		ebpf.StreamTxgSyncs: len(snapshot.TxgSyncs), ebpf.StreamExecs: len(snapshot.Execs),
		ebpf.StreamBytes: len(snapshot.Transfers), ebpf.StreamTxgWriters: len(snapshot.TxgWriters),
	}
	for stream := range snapshot.Through {
		h := StreamHealth{Rows: rows[stream], Capacity: ebpf.StreamCapacity[stream]}
		if err := snapshot.Errors[stream]; err != nil {
			h.Error = err.Error()
		}
		s.Streams[stream] = h
	}
	return s
}

func hookHealth(report ebpf.Report) []HookHealth {
	states := report.HookStates()
	hooks := slices.Sorted(maps.Keys(states))
	out := make([]HookHealth, len(hooks))
	for i, hook := range hooks {
		out[i] = HookHealth{Hook: hook.String(), State: states[hook]}
	}
	return out
}

type healthRing struct {
	mu           sync.RWMutex
	items        []DrainSummary
	first, count int
	next         uint64
}

func newHealthRing(capacity int, now time.Time) *healthRing {
	// Seeded like the feed, so a restarted probe's sequence starts past its predecessor's.
	return &healthRing{items: make([]DrainSummary, capacity), next: uint64(now.UnixMicro())}
}

func (r *healthRing) add(s DrainSummary) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.next++
	s.Seq = r.next
	if r.count == len(r.items) {
		r.items[r.first] = s
		r.first = (r.first + 1) % len(r.items)
		return
	}
	r.items[(r.first+r.count)%len(r.items)] = s
	r.count++
}

// since returns the summaries after seq, or the whole ring with reset when seq is not a cursor into it.
func (r *healthRing) since(seq uint64) ([]DrainSummary, uint64, bool) {
	if r == nil {
		return []DrainSummary{}, 0, seq != 0
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	oldest := r.next - uint64(r.count)
	reset := seq < oldest || seq > r.next
	if reset {
		seq = 0
	}
	out := []DrainSummary{}
	for i := range r.count {
		if s := r.items[(r.first+i)%len(r.items)]; s.Seq > seq {
			out = append(out, s)
		}
	}
	return out, r.next, reset
}

func (c *Collector) Health(since uint64) Health {
	status := c.Status()
	out := Health{Backend: status.Backend, Reason: status.Reason, Hooks: status.hooks}
	if out.Hooks == nil {
		out.Hooks = []HookHealth{}
	}
	out.Summaries, out.NextSeq, out.Reset = c.health.since(since)
	return out
}
