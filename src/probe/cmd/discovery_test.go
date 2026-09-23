package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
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
	go superviseDiscovery(ctx, src, sink, base, 10*time.Millisecond, slog.New(slog.NewTextHandler(io.Discard, nil)))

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
	go superviseDiscovery(ctx, src, sink, preflight.Report{OK: true}, time.Hour, slog.New(slog.NewTextHandler(io.Discard, nil)))

	time.Sleep(100 * time.Millisecond)
	if got := sink.snapshot(); len(got) != 0 {
		t.Errorf("verdicts = %+v, want none", got)
	}
}

func TestDiscoveredYet(t *testing.T) {
	var answering atomic.Bool
	src := sourceAnswering(&answering)
	ready := discoveredYet(src)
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
	if !ready() {
		t.Error("not ready after a successful refresh")
	}
}
