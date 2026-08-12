package logthrottle

import (
	"context"
	"log/slog"
	"sync"
	"testing"
	"time"
)

// sink is the shared record store behind a capture handler and every handler
// derived from it via WithAttrs/WithGroup — mirroring how real slog handlers
// share one writer.
type sink struct {
	mu      sync.Mutex
	records []slog.Record
}

func (s *sink) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.records)
}

func (s *sink) snapshot() []slog.Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]slog.Record(nil), s.records...)
}

// capture is a minimal slog.Handler that records the records it receives into a
// shared sink, folding in any attrs bound via WithAttrs.
type capture struct {
	sink  *sink
	attrs []slog.Attr
}

func newCapture() *capture { return &capture{sink: &sink{}} }

func (c *capture) Enabled(context.Context, slog.Level) bool { return true }

func (c *capture) Handle(_ context.Context, r slog.Record) error {
	rec := r.Clone()
	rec.AddAttrs(c.attrs...)
	c.sink.mu.Lock()
	c.sink.records = append(c.sink.records, rec)
	c.sink.mu.Unlock()
	return nil
}

func (c *capture) WithAttrs(attrs []slog.Attr) slog.Handler {
	return &capture{sink: c.sink, attrs: append(append([]slog.Attr{}, c.attrs...), attrs...)}
}

func (c *capture) WithGroup(string) slog.Handler { return c }

// newTestHandler builds a Handler with a controllable clock and no background
// sweeper goroutine, so tests can drive time and sweeping deterministically.
func newTestHandler(inner slog.Handler, window time.Duration, clock *time.Time) *Handler {
	return &Handler{
		inner:  inner,
		window: window,
		now:    func() time.Time { return *clock },
		shared: &shared{
			entries: make(map[string]*entry),
			stop:    make(chan struct{}),
		},
	}
}

func rec(clock time.Time, level slog.Level, msg string, attrs ...slog.Attr) slog.Record {
	r := slog.NewRecord(clock, level, msg, 0)
	r.AddAttrs(attrs...)
	return r
}

func attrValue(r slog.Record, key string) (slog.Value, bool) {
	var v slog.Value
	var ok bool
	r.Attrs(func(a slog.Attr) bool {
		if a.Key == key {
			v, ok = a.Value, true
			return false
		}
		return true
	})
	return v, ok
}

func TestFirstRecordPassesThrough(t *testing.T) {
	now := time.Unix(0, 0)
	cap := newCapture()
	h := newTestHandler(cap, 5*time.Second, &now)

	if err := h.Handle(context.Background(), rec(now, slog.LevelInfo, "hello")); err != nil {
		t.Fatal(err)
	}
	if cap.sink.count() != 1 {
		t.Fatalf("first record should pass through, got %d", cap.sink.count())
	}
}

func TestDuplicatesSuppressedThenRolledUp(t *testing.T) {
	now := time.Unix(0, 0)
	cap := newCapture()
	h := newTestHandler(cap, 5*time.Second, &now)
	ctx := context.Background()

	// 1 passthrough + 4 suppressed within the window.
	for i := 0; i < 5; i++ {
		now = now.Add(500 * time.Millisecond)
		if err := h.Handle(ctx, rec(now, slog.LevelInfo, "hot loop")); err != nil {
			t.Fatal(err)
		}
	}
	if cap.sink.count() != 1 {
		t.Fatalf("expected 1 passthrough during window, got %d", cap.sink.count())
	}

	// Advance past the window and sweep: a rollup with suppressed=4 should emit.
	now = now.Add(6 * time.Second)
	h.shared.mu.Lock()
	h.flushExpiredLocked(now)
	h.shared.mu.Unlock()

	recs := cap.sink.snapshot()
	if len(recs) != 2 {
		t.Fatalf("expected passthrough + rollup = 2 records, got %d", len(recs))
	}
	v, ok := attrValue(recs[1], "suppressed")
	if !ok {
		t.Fatal("rollup record missing suppressed attr")
	}
	if v.Int64() != 4 {
		t.Fatalf("suppressed = %d, want 4", v.Int64())
	}
}

func TestDistinctAttrsNotCollapsed(t *testing.T) {
	now := time.Unix(0, 0)
	cap := newCapture()
	h := newTestHandler(cap, 5*time.Second, &now)
	ctx := context.Background()

	h.Handle(ctx, rec(now, slog.LevelWarn, "mark failed", slog.String("path", "/a")))
	h.Handle(ctx, rec(now, slog.LevelWarn, "mark failed", slog.String("path", "/b")))

	// Different attrs => different groups => both pass through.
	if cap.sink.count() != 2 {
		t.Fatalf("distinct attrs should not collapse, got %d", cap.sink.count())
	}
}

func TestNewWindowAfterExpiryPassesThrough(t *testing.T) {
	now := time.Unix(0, 0)
	cap := newCapture()
	h := newTestHandler(cap, 5*time.Second, &now)
	ctx := context.Background()

	h.Handle(ctx, rec(now, slog.LevelInfo, "tick")) // passthrough, opens window
	now = now.Add(time.Second)
	h.Handle(ctx, rec(now, slog.LevelInfo, "tick")) // suppressed

	now = now.Add(6 * time.Second)
	h.Handle(ctx, rec(now, slog.LevelInfo, "tick")) // window elapsed => passthrough + rollup

	recs := cap.sink.snapshot()
	// passthrough(1) + rollup(suppressed=1) + passthrough(2) = 3
	if len(recs) != 3 {
		t.Fatalf("expected 3 records, got %d", len(recs))
	}
	if v, ok := attrValue(recs[1], "suppressed"); !ok || v.Int64() != 1 {
		t.Fatalf("middle record should be rollup with suppressed=1")
	}
}

func TestZeroWindowDisablesThrottling(t *testing.T) {
	cap := newCapture()
	h := New(cap, 0)
	if h != slog.Handler(cap) {
		t.Fatal("zero window should return the inner handler unchanged")
	}
}

func TestWithAttrsKeepsGroupsDistinct(t *testing.T) {
	now := time.Unix(0, 0)
	cap := newCapture()
	base := newTestHandler(cap, 5*time.Second, &now)
	ctx := context.Background()

	ha := base.WithAttrs([]slog.Attr{slog.String("comp", "a")})
	hb := base.WithAttrs([]slog.Attr{slog.String("comp", "b")})

	// Same message, but bound attrs differ => distinct groups => both emit.
	ha.Handle(ctx, rec(now, slog.LevelInfo, "msg"))
	hb.Handle(ctx, rec(now, slog.LevelInfo, "msg"))

	if cap.sink.count() != 2 {
		t.Fatalf("bound attrs should keep groups distinct, got %d", cap.sink.count())
	}
}

func TestCloseFlushesPending(t *testing.T) {
	cap := newCapture()
	h := New(cap, 50*time.Millisecond).(*Handler)
	ctx := context.Background()

	h.Handle(ctx, rec(time.Now(), slog.LevelInfo, "x")) // passthrough
	h.Handle(ctx, rec(time.Now(), slog.LevelInfo, "x")) // suppressed

	if err := h.Close(); err != nil {
		t.Fatal(err)
	}
	recs := cap.sink.snapshot()
	if len(recs) != 2 {
		t.Fatalf("Close should flush the pending rollup, got %d records", len(recs))
	}
	if v, ok := attrValue(recs[1], "suppressed"); !ok || v.Int64() != 1 {
		t.Fatal("Close rollup should carry suppressed=1")
	}
}
