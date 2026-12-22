package zfs

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

type refreshLog struct {
	mu    sync.Mutex
	pools []string
}

func (r *refreshLog) refresh(pool string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pools = append(r.pools, pool)
	return "", nil
}

func (r *refreshLog) seen() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.pools)
}

func shortenStateChangeTimers(t *testing.T, settle, gap time.Duration) {
	t.Helper()
	savedSettle, savedGap := stateChangeSettle, stateChangeMinGap
	stateChangeSettle, stateChangeMinGap = settle, gap
	t.Cleanup(func() { stateChangeSettle, stateChangeMinGap = savedSettle, savedGap })
}

func startKicker(t *testing.T, pools ...string) (*StatusKicker, *refreshLog) {
	t.Helper()
	reads := &refreshLog{}
	kicker := &StatusKicker{
		refresh: reads.refresh,
		poolsFn: func() []string { return pools },
		log:     slog.New(slog.NewTextHandler(io.Discard, nil)),
		pending: map[string]bool{},
		wake:    make(chan struct{}, 1),
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { _ = kicker.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	return kicker, reads
}

func waitForReads(t *testing.T, reads *refreshLog, n int) []string {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for len(reads.seen()) < n && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	return reads.seen()
}

func TestStatusKicker_CoalescesABurstIntoOneRead(t *testing.T) {
	shortenStateChangeTimers(t, 20*time.Millisecond, time.Hour)
	kicker, reads := startKicker(t, "tank", "pool2")
	for range 10 {
		kicker.Kick("tank")
	}
	got := waitForReads(t, reads, 1)
	time.Sleep(50 * time.Millisecond)
	if got = reads.seen(); !slices.Equal(got, []string{"tank"}) {
		t.Fatalf("reads = %v, want one read of tank", got)
	}
}

func TestStatusKicker_EventWithoutAPoolReadsEveryWatchedPool(t *testing.T) {
	shortenStateChangeTimers(t, time.Millisecond, time.Hour)
	kicker, reads := startKicker(t, "tank", "pool2")
	kicker.Kick("")
	got := waitForReads(t, reads, 2)
	slices.Sort(got)
	if !slices.Equal(got, []string{"pool2", "tank"}) {
		t.Fatalf("reads = %v, want both watched pools", got)
	}
}

func TestStatusKicker_IgnoresUnwatchedPools(t *testing.T) {
	shortenStateChangeTimers(t, time.Millisecond, time.Millisecond)
	kicker, reads := startKicker(t, "tank")
	kicker.Kick("boot-pool")
	kicker.Kick("tank")
	if got := waitForReads(t, reads, 1); !slices.Equal(got, []string{"tank"}) {
		t.Fatalf("reads = %v, want tank only", got)
	}
}

func TestStatusKicker_AKickDuringTheGapStillGetsItsRead(t *testing.T) {
	shortenStateChangeTimers(t, time.Millisecond, 100*time.Millisecond)
	kicker, reads := startKicker(t, "tank")
	kicker.Kick("tank")
	waitForReads(t, reads, 1)
	start := time.Now()
	kicker.Kick("tank")
	kicker.Kick("tank")
	got := waitForReads(t, reads, 2)
	if len(got) != 2 {
		t.Fatalf("reads = %v; the last state of a flapping member was never read", got)
	}
	if elapsed := time.Since(start); elapsed < 80*time.Millisecond {
		t.Fatalf("second read after %v, want it held to the minimum gap", elapsed)
	}
	time.Sleep(150 * time.Millisecond)
	if got := reads.seen(); len(got) != 2 {
		t.Fatalf("reads = %v, want the two kicks in the gap coalesced", got)
	}
}

func TestStatusKicker_AnEmptyPassDoesNotRearmTheGap(t *testing.T) {
	shortenStateChangeTimers(t, 20*time.Millisecond, 400*time.Millisecond)
	kicker, reads := startKicker(t, "tank")
	kicker.Kick("tank")
	time.Sleep(5 * time.Millisecond)
	kicker.Kick("tank")
	waitForReads(t, reads, 1)
	// The second kick's wake outlives the read that drained it.
	time.Sleep(450 * time.Millisecond)
	start := time.Now()
	kicker.Kick("tank")
	waitForReads(t, reads, 2)
	if elapsed := time.Since(start); elapsed > 150*time.Millisecond {
		t.Fatalf("read %v after the kick, want the settle alone: an empty pass re-armed the gap", elapsed)
	}
}

func TestZeventParser_CapturedStateChanges(t *testing.T) {
	for _, fixture := range []string{"events-v-statechange.txt", "events-v-statechange-zfs-2.4.txt"} {
		events, _ := parseZevents(t, readCapture(t, fixture))
		var changes []Zevent
		for _, event := range events {
			if event.Class == stateChangeClass {
				changes = append(changes, event)
			}
		}
		// offline, online, offline -f, clear. `zpool online` of a faulted member
		// leaves it FAULTED and posts nothing.
		if len(changes) != 4 {
			t.Fatalf("%s: got %d statechange events, want 4", fixture, len(changes))
		}
		for _, event := range changes {
			if event.Pool != "pool2" || event.At.IsZero() {
				t.Errorf("%s: statechange %#x = %+v, want pool2 at its kernel time", fixture, event.EID, event)
			}
		}
	}
}

func TestZeventSensor_KicksOnceForEachCapturedStateChange(t *testing.T) {
	defer func(saved time.Duration) { followBackoffMin = saved }(followBackoffMin)
	followBackoffMin = time.Millisecond

	capture := readCapture(t, "events-v-statechange.txt")
	runs := make(chan struct{}, 2)
	follow := func(ctx context.Context, onLine func(string)) error {
		for _, line := range strings.Split(capture, "\n") {
			onLine(line)
		}
		runs <- struct{}{}
		if len(runs) == 1 {
			return errors.New("zpool exited")
		}
		<-ctx.Done()
		return ctx.Err()
	}
	sensor, _ := newTestZeventSensor(follow, "pool2")
	var mu sync.Mutex
	var kicked []string
	sensor.OnStateChange(func(pool string) { mu.Lock(); kicked = append(kicked, pool); mu.Unlock() })

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- sensor.Run(ctx) }()
	deadline := time.After(5 * time.Second)
	for len(runs) < 2 {
		select {
		case <-deadline:
			t.Fatal("follower was not restarted")
		case <-time.After(5 * time.Millisecond):
		}
	}
	cancel()
	<-done

	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(kicked, []string{"pool2", "pool2", "pool2", "pool2"}) {
		t.Fatalf("kicked %v, want pool2 once per statechange across a replayed ring", kicked)
	}
}
