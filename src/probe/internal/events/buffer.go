package events

import (
	"strings"
	"sync"
	"time"
)

// Event represents a single fanotify file event together with the best-effort
// identity of the process that caused it, captured at event time.
type Event struct {
	// Seq is a monotonic per-event sequence number assigned on Add. It lets
	// continuous consumers drain incrementally without time-window boundary
	// gaps or double-counts. It is 0 until the event is added to a Buffer.
	Seq uint64 `json:"seq"`

	Process       string    `json:"process"`
	PID           int       `json:"pid"`
	ContainerID   string    `json:"container_id,omitempty"`
	ContainerName string    `json:"container_name,omitempty"`
	Path          string    `json:"path"`
	Op            string    `json:"op"` // "read" or "write"
	At            time.Time `json:"at"`

	// Enrichment signals (#53) — all optional, populated when readable.
	CommandLine   string `json:"command_line,omitempty"`
	Executable    string `json:"executable,omitempty"`
	ParentPID     int    `json:"parent_pid,omitempty"`
	ParentProcess string `json:"parent_process,omitempty"`
	UserID        *int   `json:"user_id,omitempty"`
	CgroupPath    string `json:"cgroup_path,omitempty"`
	Runtime       string `json:"runtime,omitempty"`

	// Container context (#172) — image and compose identity, empty for bare
	// processes and for containers not managed by compose.
	ContainerImage string `json:"container_image,omitempty"`
	ComposeProject string `json:"compose_project,omitempty"`
	ComposeService string `json:"compose_service,omitempty"`
}

// Buffer is a fixed-capacity circular sliding event window.
// All methods are safe for concurrent use.
type Buffer struct {
	mu      sync.RWMutex
	events  []Event
	cap     int
	head    int
	count   int
	nextSeq uint64 // sequence to assign to the next added event (1-based)
	dropped uint64 // events overwritten before any consumer drained them
}

// NewBuffer creates a new Buffer with the given capacity.
func NewBuffer(capacity int) *Buffer {
	return &Buffer{events: make([]Event, capacity), cap: capacity, nextSeq: 1}
}

// Add inserts an event, overwriting the oldest when full. It stamps the event
// with the next monotonic sequence number. When the buffer is at capacity the
// oldest event is evicted; if it was never drained that counts as a drop.
func (b *Buffer) Add(e Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	e.Seq = b.nextSeq
	b.nextSeq++
	if b.count == b.cap {
		// Evicting an occupied slot. Whether it was drained is the consumer's
		// concern; the overflow count is the correctness signal that draining
		// is not keeping up with capture.
		b.dropped++
	}
	b.events[b.head] = e
	b.head = (b.head + 1) % b.cap
	if b.count < b.cap {
		b.count++
	}
}

// Dropped returns the total number of events evicted by buffer overflow over
// the Buffer's lifetime. A rising count under continuous draining means the
// drain cadence is not keeping up with capture.
func (b *Buffer) Dropped() uint64 {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.dropped
}

// Drain returns events with Seq > sinceSeq, ordered oldest-first, whose paths
// start with at least one of the given prefixes (no path filter when prefixes
// is empty). nextSeq is the cursor to pass on the following call; it advances
// past every event the buffer holds, even those filtered out, so the caller
// never re-scans them. Always returns a non-nil slice.
func (b *Buffer) Drain(sinceSeq uint64, pathPrefixes []string) (out []Event, nextSeq uint64) {
	b.mu.RLock()
	defer b.mu.RUnlock()
	out = make([]Event, 0)
	nextSeq = sinceSeq
	for i := 0; i < b.count; i++ {
		// Walk oldest → newest.
		e := b.events[(b.head-b.count+i+b.cap)%b.cap]
		if e.Seq <= sinceSeq {
			continue
		}
		nextSeq = e.Seq
		if len(pathPrefixes) > 0 {
			matched := false
			for _, prefix := range pathPrefixes {
				if strings.HasPrefix(e.Path, prefix) {
					matched = true
					break
				}
			}
			if !matched {
				continue
			}
		}
		out = append(out, e)
	}
	return out, nextSeq
}

// Count returns the number of events currently held.
func (b *Buffer) Count() int {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.count
}

// Capacity returns the maximum number of events the buffer can hold.
func (b *Buffer) Capacity() int {
	return b.cap
}

// Query returns events within [at-window, at+window] whose paths start with
// at least one of the given prefixes. Always returns a non-nil slice.
func (b *Buffer) Query(at time.Time, window time.Duration, pathPrefixes []string) []Event {
	b.mu.RLock()
	defer b.mu.RUnlock()
	lo, hi := at.Add(-window), at.Add(window)
	out := make([]Event, 0)
	for i := 0; i < b.count; i++ {
		e := b.events[(b.head-1-i+b.cap)%b.cap]
		if e.At.Before(lo) || e.At.After(hi) {
			continue
		}
		for _, prefix := range pathPrefixes {
			if strings.HasPrefix(e.Path, prefix) {
				out = append(out, e)
				break
			}
		}
	}
	return out
}
