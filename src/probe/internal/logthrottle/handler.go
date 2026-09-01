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

// Handler deduplicates identical records within a rolling window: the first of
// each (level, message, attributes) group passes through, further identical
// records are counted, and the window closing emits one rollup carrying a
// "suppressed" attribute with the count.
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
	open := h.shared.entries[key]

	switch {
	case open == nil:
		h.shared.entries[key] = &entry{windowStart: now, inner: h.inner}
		h.shared.mu.Unlock()
		return h.inner.Handle(ctx, r)

	case now.Sub(open.windowStart) < h.window:
		open.suppressed++
		open.last = r.Clone()
		open.inner = h.inner
		h.shared.mu.Unlock()
		return nil

	default:
		h.flushEntryLocked(ctx, key, open)
		h.shared.entries[key] = &entry{windowStart: now, inner: h.inner}
		h.shared.mu.Unlock()
		return h.inner.Handle(ctx, r)
	}
}

func (h *Handler) WithAttrs(attrs []slog.Attr) slog.Handler {
	if len(attrs) == 0 {
		return h
	}
	var bound strings.Builder
	bound.WriteString(h.bound)
	for _, attr := range attrs {
		appendAttr(&bound, attr)
	}
	return &Handler{
		inner:  h.inner.WithAttrs(attrs),
		window: h.window,
		now:    h.now,
		bound:  bound.String(),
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
	var key strings.Builder
	key.WriteString(strconv.Itoa(int(r.Level)))
	key.WriteByte('\x00')
	key.WriteString(r.Message)
	key.WriteByte('\x00')
	key.WriteString(h.bound)

	attrs := make([]string, 0, r.NumAttrs())
	r.Attrs(func(attr slog.Attr) bool {
		var encoded strings.Builder
		appendAttr(&encoded, attr)
		attrs = append(attrs, encoded.String())
		return true
	})
	sort.Strings(attrs) // attribute order must not create distinct keys
	for _, attr := range attrs {
		key.WriteByte('\x00')
		key.WriteString(attr)
	}
	return key.String()
}

func appendAttr(out *strings.Builder, attr slog.Attr) {
	out.WriteByte('\x00')
	out.WriteString(attr.Key)
	out.WriteByte('=')
	out.WriteString(attr.Value.Resolve().String())
}

func (h *Handler) sweepLoop() {
	// Sweep at half the window so a quiet group's rollup lands within ~1.5
	// windows of its last record.
	interval := h.window / 2
	if interval <= 0 {
		interval = h.window
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-h.shared.stop:
			return
		case <-ticker.C:
			h.shared.mu.Lock()
			h.flushExpiredLocked(h.now())
			h.shared.mu.Unlock()
		}
	}
}

// The Locked suffix means the caller holds shared.mu.

func (h *Handler) flushExpiredLocked(now time.Time) {
	for key, open := range h.shared.entries {
		if now.Sub(open.windowStart) >= h.window {
			h.flushEntryLocked(context.Background(), key, open)
			delete(h.shared.entries, key)
		}
	}
}

func (h *Handler) flushEntryLocked(ctx context.Context, key string, open *entry) {
	delete(h.shared.entries, key)
	if open.suppressed == 0 {
		return
	}
	rollup := open.last.Clone()
	rollup.AddAttrs(slog.Int("suppressed", open.suppressed))
	// Best-effort: the rollup is informational, drop the error.
	_ = open.inner.Handle(ctx, rollup)
}
