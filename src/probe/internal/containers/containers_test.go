package containers

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/attribution"
)

var quiet = slog.New(slog.NewTextHandler(io.Discard, nil))

func immich() []Container {
	return []Container{{ID: "aaaa", App: "immich", Service: "server", Image: "immich-server:v1"}}
}

func TestResolve_NamesAKnownContainer(t *testing.T) {
	r := NewResolver(func(context.Context) ([]Container, error) { return immich(), nil }, quiet)
	r.refresh(context.Background())

	want := attribution.ContainerInfo{Name: "immich", Image: "immich-server:v1", Project: "immich", Service: "server"}
	if got := r.Resolve("aaaa"); got != want {
		t.Errorf("got %+v, want %+v", got, want)
	}
}

func TestRefresh_FailureKeepsTheLastSnapshot(t *testing.T) {
	fail := false
	r := NewResolver(func(context.Context) ([]Container, error) {
		if fail {
			return nil, errors.New("middlewared restarting")
		}
		return immich(), nil
	}, quiet)
	r.refresh(context.Background())
	fail = true
	r.refresh(context.Background())

	if got := r.Resolve("aaaa"); got.Project != "immich" {
		t.Errorf("a failed refresh forgot a running container: %+v", got)
	}
}

func TestResolve_MissKicksOneRefreshPerFloor(t *testing.T) {
	r := NewResolver(func(context.Context) ([]Container, error) { return nil, nil }, quiet)
	clock := time.Unix(1_000_000, 0)
	r.now = func() time.Time { return clock }

	drain := func() bool { return kicked(r) }
	if r.Resolve("unknown"); !drain() {
		t.Fatal("a miss did not ask for a refresh")
	}
	if r.Resolve("unknown"); drain() {
		t.Error("a second miss inside the floor asked again")
	}
	clock = clock.Add(missFloor)
	if r.Resolve("unknown"); !drain() {
		t.Error("a miss past the floor did not ask again")
	}
}

// harness runs the refresh loop by hand on a simulated clock.
type harness struct {
	*Resolver
	clock   time.Time
	listed  []Container
	err     error
	during  func() // runs while a query is in flight
	queries int
}

func newHarness() *harness {
	h := &harness{clock: time.Unix(1_000_000, 0)}
	h.Resolver = NewResolver(func(context.Context) ([]Container, error) {
		h.queries++
		listed, err := h.listed, h.err
		if h.during != nil {
			h.during()
		}
		return listed, err
	}, quiet)
	h.now = func() time.Time { return h.clock }
	return h
}

// poll resolves ids every 15s for d, as the capture path does for a busy container.
func (h *harness) poll(d time.Duration, ids ...string) {
	for end := h.clock.Add(d); h.clock.Before(end); h.clock = h.clock.Add(15 * time.Second) {
		for _, id := range ids {
			h.Resolve(id)
		}
		if kicked(h.Resolver) {
			h.refresh(context.Background())
		}
	}
}

func (h *harness) wantQueries(t *testing.T, want int, when string) {
	t.Helper()
	if h.queries != want {
		t.Errorf("%s: %d queries, want %d", when, h.queries, want)
	}
	h.queries = 0
}

func kicked(r *Resolver) bool {
	select {
	case <-r.kick:
		return true
	default:
		return false
	}
}

func TestBackoff_UnknownContainerStopsDrivingQueries(t *testing.T) {
	h := newHarness()
	h.poll(time.Hour, "unknown")
	h.wantQueries(t, 9, "first hour")
	h.poll(23*time.Hour, "unknown")
	h.wantQueries(t, 5, "rest of the first day")
	h.poll(10*24*time.Hour, "unknown")
	h.wantQueries(t, 10, "next ten days")
}

func TestBackoff_UnknownContainersShareQueries(t *testing.T) {
	h := newHarness()
	h.poll(24*time.Hour, "unknown-1", "unknown-2", "unknown-3")
	h.wantQueries(t, 14, "first day")
}

func TestBackoff_NewAppIsNotDelayedByAnUnknownContainer(t *testing.T) {
	h := newHarness()
	h.poll(24*time.Hour, "unknown")
	h.queries = 0

	h.listed = immich()
	h.poll(15*time.Second, "unknown", "aaaa")
	h.wantQueries(t, 1, "a new app's first miss")
	if got := h.Resolve("aaaa"); got.Project != "immich" {
		t.Errorf("new app not named after its first query: %+v", got)
	}
}

func TestBackoff_LateListedAppIsNamedWithinTheQuickChecks(t *testing.T) {
	h := newHarness()
	h.poll((quickChecks-1)*missFloor, "aaaa")
	h.wantQueries(t, quickChecks-1, "before it is listed")

	h.listed = immich()
	h.poll(missFloor, "aaaa")
	if got := h.Resolve("aaaa"); got.Project != "immich" {
		t.Errorf("late-listed app still unnamed: %+v", got)
	}
}

func TestBackoff_ListingAnIDClearsIt(t *testing.T) {
	h := newHarness()
	h.poll(time.Hour, "aaaa")
	h.listed = immich()
	h.poll(time.Hour, "aaaa")
	if got := h.Resolve("aaaa"); got.Project != "immich" {
		t.Fatalf("app listed after an hour still unnamed: %+v", got)
	}
	if len(h.missing) != 0 {
		t.Errorf("a listed id is still remembered as missing")
	}

	h.listed = nil
	h.refresh(context.Background())
	h.queries = 0
	h.poll(quickChecks*missFloor, "aaaa")
	h.wantQueries(t, quickChecks, "missing again")
}

func TestBackoff_FailedQueryDoesNotCount(t *testing.T) {
	h := newHarness()
	h.err = errors.New("middlewared restarting")
	h.poll(10*time.Minute, "aaaa")
	h.wantQueries(t, 40, "while app.query fails")

	h.err = nil
	h.poll((quickChecks-1)*missFloor, "aaaa")
	h.wantQueries(t, quickChecks-1, "quick checks after it recovers")
}

func TestBackoff_IDFirstMissedDuringAQueryIsNotCounted(t *testing.T) {
	h := newHarness()
	h.Resolve("before")
	h.during = func() { h.Resolve("during") }
	h.refresh(context.Background())
	if got := h.missing["before"].checks; got != 1 {
		t.Errorf("id missed before the query: %d checks, want 1", got)
	}
	if got := h.missing["during"].checks; got != 0 {
		t.Errorf("id first missed during the query: %d checks, want 0", got)
	}

	h.during = nil
	h.refresh(context.Background())
	if got := h.missing["during"].checks; got != 1 {
		t.Errorf("id first missed during the previous query: %d checks, want 1", got)
	}
}

func TestBackoff_RememberedIDsAreBounded(t *testing.T) {
	h := newHarness()
	h.poll(time.Hour, "unknown")
	backoff := h.missing["unknown"]
	for i := range 4 * maxMissing {
		h.clock = h.clock.Add(time.Second)
		h.Resolve(fmt.Sprintf("short-lived-%d", i))
		h.Resolve("unknown")
	}
	if n := len(h.missing); n != maxMissing {
		t.Errorf("%d ids remembered, want %d", n, maxMissing)
	}
	if h.missing["unknown"] != backoff {
		t.Error("containers that came and went reset a running container's backoff")
	}
}

func TestRun_RefreshesWhenAMissKicks(t *testing.T) {
	var calls atomic.Int32
	r := NewResolver(func(context.Context) ([]Container, error) {
		calls.Add(1)
		return immich(), nil
	}, quiet)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.Run(ctx) //nolint:errcheck

	waitFor(t, func() bool { return calls.Load() == 1 })
	r.Resolve("not-yet-known")
	waitFor(t, func() bool { return calls.Load() == 2 })
}

// The apps pool may be asleep; a timer-driven app.query could be what wakes it.
func TestRun_NeverRefreshesOnATimerOnceSeeded(t *testing.T) {
	var calls atomic.Int32
	r := NewResolver(func(context.Context) ([]Container, error) {
		calls.Add(1)
		return immich(), nil
	}, quiet)
	r.seedRetry = time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.Run(ctx) //nolint:errcheck

	waitFor(t, func() bool { return calls.Load() == 1 })
	time.Sleep(50 * time.Millisecond)
	if n := calls.Load(); n != 1 {
		t.Errorf("app.query called %d times with no miss, want 1", n)
	}
}

func TestRun_RetriesTheSeedUntilItLands(t *testing.T) {
	var calls atomic.Int32
	r := NewResolver(func(context.Context) ([]Container, error) {
		if calls.Add(1) < 3 {
			return nil, errors.New("not connected yet")
		}
		return immich(), nil
	}, quiet)
	r.seedRetry = time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go r.Run(ctx) //nolint:errcheck

	waitFor(t, func() bool { return r.Resolve("aaaa").Project == "immich" })
}

func TestResolve_EmptyIDNeverKicks(t *testing.T) {
	r := NewResolver(nil, quiet)
	if got := r.Resolve(""); got != (attribution.ContainerInfo{}) {
		t.Errorf("got %+v", got)
	}
	if len(r.kick) != 0 {
		t.Error("an empty id asked for a refresh")
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met in time")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
