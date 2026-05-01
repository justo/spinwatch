// Package fatrace maintains a circular buffer of filesystem write events.
package fatrace

import (
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

var lineRE = regexp.MustCompile(`^(\S+)\((\d+)\):[A-Z]+\s+(.+)$`)

type Event struct {
	Process string
	PID     int
	Path    string
	At      time.Time
}

// Parse parses a single fatrace output line. Returns false if unparseable.
func Parse(line string) (Event, bool) {
	m := lineRE.FindStringSubmatch(strings.TrimSpace(line))
	if m == nil {
		return Event{}, false
	}
	pid, _ := strconv.Atoi(m[2])
	return Event{Process: m[1], PID: pid, Path: m[3], At: time.Now()}, true
}

// Buffer is a thread-safe circular buffer of fatrace events.
type Buffer struct {
	mu     sync.RWMutex
	events []Event
	cap    int
	head   int
	count  int
}

func NewBuffer(capacity int) *Buffer {
	return &Buffer{events: make([]Event, capacity), cap: capacity}
}

func (b *Buffer) Add(e Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.events[b.head] = e
	b.head = (b.head + 1) % b.cap
	if b.count < b.cap {
		b.count++
	}
}

// Count returns the number of events currently in the buffer.
func (b *Buffer) Count() int {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.count
}

// Recent returns the last n events from the buffer (newest first), unfiltered.
// Used by the debug HTTP server to verify events are being captured at all.
func (b *Buffer) Recent(n int) []Event {
	b.mu.RLock()
	defer b.mu.RUnlock()
	if n > b.count {
		n = b.count
	}
	out := make([]Event, n)
	for i := 0; i < n; i++ {
		out[i] = b.events[(b.head-1-i+b.cap)%b.cap]
	}
	return out
}

// Query returns events whose path starts with any of the given prefixes
// and whose timestamp falls within [at-window, at+window].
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

// Runner watches a set of filesystem paths and feeds write events into a Buffer.
// On Linux it uses native fanotify with FAN_MARK_FILESYSTEM so events from
// host-side processes (samba, NFS, etc.) are captured even when the path is a
// bind mount inside the container. On other platforms it falls back to the
// fatrace subprocess.
type Runner struct {
	buf        *Buffer
	watchPaths []string
	log        *slog.Logger
}

func NewRunner(buf *Buffer, watchPaths []string, log *slog.Logger) *Runner {
	return &Runner{buf: buf, watchPaths: watchPaths, log: log}
}
