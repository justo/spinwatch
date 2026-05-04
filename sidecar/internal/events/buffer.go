package events

import (
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var lineRE = regexp.MustCompile(`^(\S+)\((\d+)\):[A-Z]+\s+(.+)$`)

// Event represents a single fanotify write event.
type Event struct {
	Process       string    `json:"process"`
	PID           int       `json:"pid"`
	ContainerID   string    `json:"container_id,omitempty"`
	ContainerName string    `json:"container_name,omitempty"`
	Path          string    `json:"path"`
	At            time.Time `json:"at"`
}

// Parse parses a single line of fatrace output into an Event.
func Parse(line string) (Event, bool) {
	m := lineRE.FindStringSubmatch(strings.TrimSpace(line))
	if m == nil {
		return Event{}, false
	}
	pid, _ := strconv.Atoi(m[2])
	return Event{Process: m[1], PID: pid, Path: m[3], At: time.Now()}, true
}

// Buffer is a fixed-capacity circular sliding event window.
// All methods are safe for concurrent use.
type Buffer struct {
	mu     sync.RWMutex
	events []Event
	cap    int
	head   int
	count  int
}

// NewBuffer creates a new Buffer with the given capacity.
func NewBuffer(capacity int) *Buffer {
	return &Buffer{events: make([]Event, capacity), cap: capacity}
}

// Add inserts an event, overwriting the oldest when full.
func (b *Buffer) Add(e Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.events[b.head] = e
	b.head = (b.head + 1) % b.cap
	if b.count < b.cap {
		b.count++
	}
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
// at least one of the given prefixes.
func (b *Buffer) Query(at time.Time, window time.Duration, pathPrefixes []string) []Event {
	b.mu.RLock()
	defer b.mu.RUnlock()
	lo, hi := at.Add(-window), at.Add(window)
	var out []Event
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
