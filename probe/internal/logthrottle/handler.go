// Package logthrottle provides a slog.Handler middleware that collapses bursts
// of identical log records into a single line plus a periodic rollup.
//
// It is a safety net for hot loops: any call site that emits the same record
// (same level, message, and attributes) many times in quick succession is
// throttled to the first occurrence per window, with a trailing
// "(suppressed N)" summary so the volume is still visible without flooding the
// log. Records that differ in any attribute are treated as distinct and pass
// through independently.
package logthrottle

import (
	"context"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Handler wraps another slog.Handler, deduplicating identical records within a
// rolling window. The first record of each (level, message, attributes) group
// passes through immediately; further identical records inside the window are
// counted and suppressed. When the window closes, a single rollup record is
// emitted carrying a "suppressed" attribute with the count.
type Handler struct {
	inner  slog.Handler
	window time.Duration
	now    func() time.Time

	// bound holds attributes attached via WithAttrs/WithGroup so they
	// participate in the dedup key (two loggers with different bound attrs must
	// not collapse into each other).
	bound string

	shared *shared
}

// shared is the throttle state common to a Handler and every handler derived
// from it via WithAttrs/WithGroup. They all dedup against one map and share one
// sweeper goroutine.
type shared struct {
	mu      sync.Mutex
	entries map[string]*entry
	stop    chan struct{}
	stopped bool
}

type entry struct {
	windowStart time.Time
	suppressed  int
	// last is a clone of the most recent suppressed record, re-emitted (with a
	// suppressed count) when the window closes so the rollup keeps its context.
	last  slog.Record
	inner slog.Handler // handler the record arrived through (carries its bound attrs)
}

// New wraps inner so that identical records emitted within window are collapsed
// to one line plus a rollup. A window of 0 disables throttling and returns
// inner unchanged. Call Close to stop the background sweeper.
func New(inner slog.Handler, window time.Duration) slog.Handler {
	if window <= 0 {
		return inner
	}
	h := &Handler{
		inner:  inner,
		window: window,
		now:    time.Now,
		shared: &shared{
			entries: make(map[string]*entry),
			stop:    make(chan struct{}),
		},
	}
	go h.sweepLoop()
	return h
}

// Close stops the background sweeper and flushes any pending rollups. It is safe
// to call more than once. The wrapped handler is not closed.
func (h *Handler) Close() error {
	h.shared.mu.Lock()
	if !h.shared.stopped {
		h.shared.stopped = true
		close(h.shared.stop)
	}
	h.flushExpiredLocked(h.now().Add(h.window)) // force-flush everything
	h.shared.mu.Unlock()
	return nil
}

func (h *Handler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.inner.Enabled(ctx, level)
}

func (h *Handler) Handle(ctx context.Context, r slog.Record) error {
	key := h.key(r)

	h.shared.mu.Lock()
	now := h.now()
	e := h.shared.entries[key]

	switch {
	case e == nil:
		// First record of a new group — pass through immediately.
		h.shared.entries[key] = &entry{windowStart: now, inner: h.inner}
		h.shared.mu.Unlock()
		return h.inner.Handle(ctx, r)

	case now.Sub(e.windowStart) < h.window:
		// Inside the window — suppress and remember for the rollup.
		e.suppressed++
		e.last = r.Clone()
		e.inner = h.inner
		h.shared.mu.Unlock()
		return nil

	default:
		// Window elapsed — flush the previous window, then start a new one with
		// this record passing through.
		h.flushEntryLocked(ctx, key, e)
		h.shared.entries[key] = &entry{windowStart: now, inner: h.inner}
		h.shared.mu.Unlock()
		return h.inner.Handle(ctx, r)
	}
}

func (h *Handler) WithAttrs(attrs []slog.Attr) slog.Handler {
	if len(attrs) == 0 {
		return h
	}
	var b strings.Builder
	b.WriteString(h.bound)
	for _, a := range attrs {
		appendAttr(&b, a)
	}
	return &Handler{
		inner:  h.inner.WithAttrs(attrs),
		window: h.window,
		now:    h.now,
		bound:  b.String(),
		shared: h.shared,
	}
}

func (h *Handler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	return &Handler{
		inner:  h.inner.WithGroup(name),
		window: h.window,
		now:    h.now,
		bound:  h.bound + "\x00group=" + name,
		shared: h.shared,
	}
}

// key builds the dedup key from level, message, bound attrs, and the record's
// own attributes. Records identical in all of these collapse together.
func (h *Handler) key(r slog.Record) string {
	var b strings.Builder
	b.WriteString(strconv.Itoa(int(r.Level)))
	b.WriteByte('\x00')
	b.WriteString(r.Message)
	b.WriteByte('\x00')
	b.WriteString(h.bound)
	attrs := make([]string, 0, r.NumAttrs())
	r.Attrs(func(a slog.Attr) bool {
		var ab strings.Builder
		appendAttr(&ab, a)
		attrs = append(attrs, ab.String())
		return true
	})
	sort.Strings(attrs) // attribute order must not create distinct keys
	for _, a := range attrs {
		b.WriteByte('\x00')
		b.WriteString(a)
	}
	return b.String()
}

func appendAttr(b *strings.Builder, a slog.Attr) {
	b.WriteByte('\x00')
	b.WriteString(a.Key)
	b.WriteByte('=')
	b.WriteString(a.Value.Resolve().String())
}

func (h *Handler) sweepLoop() {
	// Sweep at half the window so a quiet group's rollup lands within ~1.5
	// windows of its last record.
	tick := h.window / 2
	if tick <= 0 {
		tick = h.window
	}
	t := time.NewTicker(tick)
	defer t.Stop()
	for {
		select {
		case <-h.shared.stop:
			return
		case <-t.C:
			h.shared.mu.Lock()
			h.flushExpiredLocked(h.now())
			h.shared.mu.Unlock()
		}
	}
}

// flushExpiredLocked emits rollups for and removes every group whose window has
// closed as of now. Caller holds shared.mu.
func (h *Handler) flushExpiredLocked(now time.Time) {
	for key, e := range h.shared.entries {
		if now.Sub(e.windowStart) >= h.window {
			h.flushEntryLocked(context.Background(), key, e)
			delete(h.shared.entries, key)
		}
	}
}

// flushEntryLocked emits the suppressed-count rollup for one group (if any were
// suppressed) and clears the key. Caller holds shared.mu.
func (h *Handler) flushEntryLocked(ctx context.Context, key string, e *entry) {
	delete(h.shared.entries, key)
	if e.suppressed == 0 {
		return
	}
	rec := e.last.Clone()
	rec.AddAttrs(slog.Int("suppressed", e.suppressed))
	// Best-effort: the rollup is informational, drop the error.
	_ = e.inner.Handle(ctx, rec)
}
