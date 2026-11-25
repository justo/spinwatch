package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/discovery"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
)

type recordedVerdicts struct {
	mu      sync.Mutex
	reports []preflight.Report
}

func (r *recordedVerdicts) SetPreflight(report preflight.Report) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.reports = append(r.reports, report)
}

func (r *recordedVerdicts) snapshot() []preflight.Report {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]preflight.Report(nil), r.reports...)
}

func (r *recordedVerdicts) await(t *testing.T, n int) []preflight.Report {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if got := r.snapshot(); len(got) >= n {
			return got
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("got %d verdicts, want %d", len(r.snapshot()), n)
	return nil
}

func sourceAnswering(answering *atomic.Bool) *discovery.Source {
	pool := "tank"
	return discovery.New(discovery.Options{
		Disks: func(context.Context) ([]platform.Disk, error) {
			if !answering.Load() {
				return nil, platform.ErrNotConfigured
			}
			return []platform.Disk{{DevName: "sda", Pool: &pool}}, nil
		},
		Aliases: func() (map[string]string, error) { return map[string]string{}, nil },
		Log:     slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
}

// A fresh install has no key until the operator installs one from the setup
// page; the probe must report that, then recover once the key works.
func TestSuperviseDiscovery_DiagnosticUntilMembersAppear(t *testing.T) {
	var answering atomic.Bool
	src := sourceAnswering(&answering)
	sink := &recordedVerdicts{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	base := preflight.Report{OK: true}
	go superviseDiscovery(ctx, src, stateIs(platform.StateDisabled), sink, base, 10*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))

	failing := sink.await(t, 1)[0]
	if failing.OK || len(failing.Failures()) != 1 || failing.Failures()[0] != "monitored_devices" {
		t.Fatalf("verdict = %+v, want only monitored_devices failing", failing)
	}
	if len(base.Checks) != 0 {
		t.Errorf("base report mutated: %+v", base.Checks)
	}

	answering.Store(true)
	if err := src.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if recovered := sink.await(t, 2)[1]; !recovered.OK {
		t.Errorf("verdict after members appeared = %+v, want passing", recovered)
	}
}

// The ordinary restart: core replays the key within the grace, so nothing is
// ever reported.
func TestSuperviseDiscovery_SilentWhenMembersArriveInTime(t *testing.T) {
	var answering atomic.Bool
	answering.Store(true)
	src := sourceAnswering(&answering)
	sink := &recordedVerdicts{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := src.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	go superviseDiscovery(ctx, src, stateIs(platform.StateConnected), sink, preflight.Report{OK: true}, time.Hour, slog.New(slog.NewTextHandler(io.Discard, nil)))

	time.Sleep(100 * time.Millisecond)
	if got := sink.snapshot(); len(got) != 0 {
		t.Errorf("verdicts = %+v, want none", got)
	}
}

func stateIs(s platform.State) func() platform.State { return func() platform.State { return s } }

// After an upgrade the web server can stay down for minutes with a key that
// still works (#353): the check must not send the operator to replace it, and
// must change its advice once the key is actually rejected.
func TestSuperviseDiscovery_DetailFollowsPlatformState(t *testing.T) {
	var answering atomic.Bool
	src := sourceAnswering(&answering)
	var state atomic.Value
	state.Store(platform.StateUnreachable)
	sink := &recordedVerdicts{}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go superviseDiscovery(ctx, src, func() platform.State { return state.Load().(platform.State) }, sink,
		preflight.Report{OK: true}, 10*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))

	detail := func(r preflight.Report) string { return r.Checks[len(r.Checks)-1].Detail }
	if d := detail(sink.await(t, 1)[0]); !strings.Contains(d, "not answering") || strings.Contains(d, "API key") {
		t.Errorf("unreachable detail = %q, want middlewared not answering and no mention of the key", d)
	}

	state.Store(platform.StateConnecting)
	time.Sleep(1500 * time.Millisecond)
	if got := len(sink.snapshot()); got != 1 {
		t.Errorf("%d verdicts after connecting, want the unreachable one unchanged", got)
	}

	state.Store(platform.StateUnauthenticated)
	if d := detail(sink.await(t, 2)[1]); !strings.Contains(d, "API key") {
		t.Errorf("rejected detail = %q, want it to name the API key", d)
	}
}

func TestDiscoveryCause(t *testing.T) {
	var answering atomic.Bool
	src := sourceAnswering(&answering)
	for state, want := range map[platform.State]preflight.DiscoveryCause{
		platform.StateConnecting:      preflight.DiscoveryUnanswered,
		platform.StateUnreachable:     preflight.DiscoveryUnanswered,
		platform.StateUnauthenticated: preflight.DiscoveryRejected,
		platform.StateDisabled:        preflight.DiscoveryRejected,
		platform.StateConnected:       preflight.DiscoveryRejected,
	} {
		if got := discoveryCause(src, stateIs(state)); got != want {
			t.Errorf("%s: cause = %v, want %v", state, got, want)
		}
	}
	answering.Store(true)
	if err := src.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := discoveryCause(src, stateIs(platform.StateUnreachable)); got != preflight.DiscoveryEmpty {
		t.Errorf("after an answer: cause = %v, want DiscoveryEmpty", got)
	}
}

func TestWarmedAfter(t *testing.T) {
	var answering atomic.Bool
	src := sourceAnswering(&answering)
	read := make(chan string, 8)
	ready := warmedAfter(t.Context(), src, func(pool string) { read <- pool })
	if ready() {
		t.Error("ready before any answer")
	}
	if err := src.Refresh(context.Background()); !errors.Is(err, platform.ErrNotConfigured) {
		t.Fatalf("Refresh = %v", err)
	}
	if ready() {
		t.Error("ready after a failed refresh")
	}
	answering.Store(true)
	if err := src.Refresh(context.Background()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-read:
	case <-time.After(2 * time.Second):
		t.Fatal("no pool was read after discovery answered")
	}
	deadline := time.Now().Add(2 * time.Second)
	for !ready() && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if !ready() {
		t.Error("not ready after a successful refresh and its pool reads")
	}
}
