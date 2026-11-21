package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync/atomic"
	"testing"
	"time"
)

type flakySensor struct {
	failures int32
	runs     atomic.Int32
	running  chan struct{}
}

func (f *flakySensor) Name() string { return "flaky" }

func (f *flakySensor) Run(ctx context.Context) error {
	if f.runs.Add(1) <= f.failures {
		return errors.New("epoll_wait: EBADF")
	}
	close(f.running)
	<-ctx.Done()
	return nil
}

func TestSensorSupervisorRestartsAFailedSensorAndReportsIt(t *testing.T) {
	sv := newSensorSupervisor(slog.New(slog.NewTextHandler(io.Discard, nil)))
	var waits []time.Duration
	sv.sleep = func(_ context.Context, d time.Duration) bool { waits = append(waits, d); return true }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	s := &flakySensor{failures: 3, running: make(chan struct{})}
	sv.start(ctx, s)
	select {
	case <-s.running:
	case <-time.After(5 * time.Second):
		t.Fatal("sensor was not restarted after failing")
	}

	got := sv.Failures()
	if len(got) != 1 || got[0].Name != "flaky" || got[0].Failures != 3 || !got[0].Running || got[0].LastError == "" {
		t.Fatalf("failures = %+v, want flaky failed 3 times and running again", got)
	}
	want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second}
	if len(waits) != len(want) {
		t.Fatalf("waits = %v, want %v", waits, want)
	}
	for i := range want {
		if waits[i] != want[i] {
			t.Errorf("waits = %v, want %v", waits, want)
		}
	}
}

func TestSensorSupervisorReportsNothingForAHealthySensor(t *testing.T) {
	sv := newSensorSupervisor(slog.New(slog.NewTextHandler(io.Discard, nil)))
	ctx, cancel := context.WithCancel(context.Background())
	s := &flakySensor{running: make(chan struct{})}
	sv.start(ctx, s)
	<-s.running
	cancel()
	if got := sv.Failures(); len(got) != 0 {
		t.Fatalf("failures = %+v, want none", got)
	}
}
