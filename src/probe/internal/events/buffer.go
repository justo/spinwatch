package events

import (
	"strings"
	"sync"
	"time"
)

// Event is a single fanotify file event together with the best-effort identity
// of the process that caused it, captured at event time.
type Event struct {
	// Seq is a monotonic per-event sequence number assigned on Add, letting
	// continuous consumers drain incrementally without time-window boundary
	// gaps or double-counts. It is 0 until the event is added to a Buffer.
	Seq uint64 `json:"seq"`

	Process       string    `json:"process"`
	PID           int       `json:"pid"`
	ContainerID   string    `json:"container_id,omitempty"`
	ContainerName string    `json:"container_name,omitempty"`
	Path          string    `json:"path"`
	Op            string    `json:"op"` // "read", "write" or "list"
	At            time.Time `json:"at"`
	// Dirs is how many directory reads a "list" event stands for.
	Dirs int `json:"dirs,omitempty"`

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

// Buffer is a fixed-capacity circular sliding event window. All methods are
// safe for concurrent use.
type Buffer struct {
	mu        sync.RWMutex
	events    []Event
	capacity  int
	head      int
	count     int
	nextSeq   uint64 // sequence to assign to the next added event (1-based)
	drainedTo uint64 // highest seq a Drain has passed; 0 until the first one
	dropped   uint64 // events overwritten before any consumer drained them
	overflows uint64 // kernel queue overflows: events lost before reaching the ring
}

func NewBuffer(capacity int) *Buffer {
	return &Buffer{events: make([]Event, capacity), capacity: capacity, nextSeq: 1}
}

// Add stamps the event with the next sequence number and inserts it,
// overwriting the oldest when full.
func (b *Buffer) Add(event Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	event.Seq = b.nextSeq
	b.nextSeq++
	// The ring is also the wake-query window, so it is full in steady state:
	// only an eviction a drainer never read is a loss (#435).
	if b.count == b.capacity && b.drainedTo > 0 && b.events[b.head].Seq > b.drainedTo {
		b.dropped++
	}
	b.events[b.head] = event
	b.head = (b.head + 1) % b.capacity
	if b.count < b.capacity {
		b.count++
	}
}

// Dropped counts events evicted before a Drain reached them, once anything has
// drained. A rising value means the drain cadence is not keeping up with capture.
func (b *Buffer) Dropped() uint64 {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.dropped
}

// NoteOverflow records that the capture queue overflowed. How many events were
// lost is unknowable, so this counts overflows, not events.
func (b *Buffer) NoteOverflow() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.overflows++
}

// Overflows counts capture-queue overflows since start. Unlike Dropped, a rise
// means events never reached the ring, so even a Query window can be incomplete.
func (b *Buffer) Overflows() uint64 {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.overflows
}

// Drain returns events with Seq > sinceSeq, oldest first, matching any of
// pathPrefixes — an empty prefix list matches everything here, unlike Query.
//
// nextSeq is the cursor for the following call. It advances past every event
// the buffer holds, including those the path filter rejected, so the caller
// never re-scans them. Always returns a non-nil slice.
func (b *Buffer) Drain(sinceSeq uint64, pathPrefixes []string) (drained []Event, nextSeq uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	defer func() { b.drainedTo = max(b.drainedTo, nextSeq) }()
	// A cursor this buffer never issued is a previous process's: resume from now,
	// as core's priming does, rather than wait for seqs to catch up to it.
	if sinceSeq >= b.nextSeq {
		sinceSeq = b.nextSeq - 1
	}
	drained = make([]Event, 0)
	nextSeq = sinceSeq
	for offset := range b.count { // oldest → newest
		event := b.events[(b.head-b.count+offset+b.capacity)%b.capacity]
		if event.Seq <= sinceSeq {
			continue
		}
		nextSeq = event.Seq
		if len(pathPrefixes) > 0 && !matchesAnyPrefix(event.Path, pathPrefixes) {
			continue
		}
		drained = append(drained, event)
	}
	return drained, nextSeq
}

// Query returns events within [at-window, at+window] matching any of
// pathPrefixes. An empty prefix list matches *nothing* — the opposite of
// Drain, and deliberate: a wake query names the paths it is attributing, so an
// unfiltered one would be a caller bug rather than a request for everything.
// Always returns a non-nil slice.
func (b *Buffer) Query(at time.Time, window time.Duration, pathPrefixes []string) []Event {
	b.mu.RLock()
	defer b.mu.RUnlock()
	from, to := at.Add(-window), at.Add(window)
	matched := make([]Event, 0)
	for age := range b.count { // newest → oldest
		event := b.events[(b.head-1-age+b.capacity)%b.capacity]
		if event.At.Before(from) || event.At.After(to) {
			continue
		}
		if matchesAnyPrefix(event.Path, pathPrefixes) {
			matched = append(matched, event)
		}
	}
	return matched
}

func (b *Buffer) Count() int {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.count
}

func (b *Buffer) Capacity() int {
	return b.capacity
}

func matchesAnyPrefix(path string, prefixes []string) bool {
	for _, prefix := range prefixes {
		if strings.HasPrefix(path, prefix) {
			return true
		}
	}
	return false
}
