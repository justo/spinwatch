// Package fatrace runs fatrace and maintains a circular buffer of write events.
package fatrace

import (
	"bufio"
	"context"
	"fmt"
	"log/slog"
	"os/exec"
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

// Runner spawns fatrace and feeds its output into a Buffer.
type Runner struct {
	buf *Buffer
	log *slog.Logger
}

func NewRunner(buf *Buffer, log *slog.Logger) *Runner {
	return &Runner{buf: buf, log: log}
}

func (r *Runner) Run(ctx context.Context) error {
	cmd := exec.CommandContext(ctx, "fatrace", "-f", "W")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("fatrace pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("fatrace start: %w", err)
	}
	scanner := bufio.NewScanner(stdout)
	for scanner.Scan() {
		if e, ok := Parse(scanner.Text()); ok {
			r.buf.Add(e)
		}
	}
	return cmd.Wait()
}
