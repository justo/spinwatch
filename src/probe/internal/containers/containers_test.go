package containers

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events/attribution"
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

	drain := func() bool {
		select {
		case <-r.kick:
			return true
		default:
			return false
		}
	}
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
