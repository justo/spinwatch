package poller_test

import (
	"context"
	"testing"
	"time"

	"github.com/justo/spinwatch/internal/poller"
)

func stubSmartctl(states []string) poller.SmartctlFn {
	i := 0
	return func(device string) (string, error) {
		s := states[i]
		if i < len(states)-1 {
			i++
		}
		return s, nil
	}
}

func TestTransitionStandbyToActive(t *testing.T) {
	out := make(chan poller.Transition, 4)
	p := poller.New("/dev/sdb", 10*time.Millisecond, stubSmartctl([]string{"STANDBY_Z", "ACTIVE"}), nil, out)

	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	go p.Run(ctx)
	<-ctx.Done()

	if len(out) == 0 {
		t.Fatal("expected at least one transition")
	}
	tr := <-out
	if tr.From != "STANDBY_Z" || tr.To != "ACTIVE" {
		t.Errorf("expected STANDBY_Z→ACTIVE, got %s→%s", tr.From, tr.To)
	}
}

func TestTransitionThroughIdleStates(t *testing.T) {
	out := make(chan poller.Transition, 8)
	states := []string{"IDLE_B", "IDLE_C", "STANDBY_Z"}
	p := poller.New("/dev/sdb", 10*time.Millisecond, stubSmartctl(states), nil, out)

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()
	go p.Run(ctx)
	<-ctx.Done()

	if len(out) < 2 {
		t.Fatalf("expected at least 2 transitions, got %d", len(out))
	}
	first := <-out
	if first.From != "IDLE_B" || first.To != "IDLE_C" {
		t.Errorf("expected IDLE_B→IDLE_C, got %s→%s", first.From, first.To)
	}
}

func TestNoTransitionWhenStateUnchanged(t *testing.T) {
	out := make(chan poller.Transition, 4)
	p := poller.New("/dev/sdb", 10*time.Millisecond, stubSmartctl([]string{"IDLE_B", "IDLE_B", "IDLE_B"}), nil, out)

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	go p.Run(ctx)
	<-ctx.Done()

	if len(out) != 0 {
		t.Errorf("expected no transitions, got %d", len(out))
	}
}

func TestMultiplePollersShareChannel(t *testing.T) {
	out := make(chan poller.Transition, 16)

	devices := []string{"/dev/sda", "/dev/sdb", "/dev/sdd"}
	states := map[string][]string{
		"/dev/sda": {"ACTIVE", "STANDBY"},
		"/dev/sdb": {"IDLE_A", "STANDBY"},
		"/dev/sdd": {"IDLE_B", "IDLE_C"},
	}

	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()

	for _, dev := range devices {
		d := dev
		p := poller.New(d, 10*time.Millisecond, stubSmartctl(states[d]), nil, out)
		go p.Run(ctx)
	}
	<-ctx.Done()

	// Collect all transitions; verify each came from a known device
	seen := map[string]int{}
	for len(out) > 0 {
		tr := <-out
		seen[tr.Device]++
		found := false
		for _, dev := range devices {
			if tr.Device == dev {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("transition from unknown device %q", tr.Device)
		}
	}
	// Each device should have emitted exactly one transition (state change)
	for _, dev := range devices {
		if seen[dev] != 1 {
			t.Errorf("device %s: expected 1 transition, got %d", dev, seen[dev])
		}
	}
}

func TestNormalizePowerMode(t *testing.T) {
	cases := []struct {
		input string
		want  string
	}{
		{"ACTIVE or IDLE", "ACTIVE"},
		{"ACTIVE OR IDLE", "ACTIVE"},
		{"  ACTIVE or IDLE  ", "ACTIVE"},
		{"IDLE_A", "IDLE_A"},
		{"IDLE_B", "IDLE_B"},
		{"STANDBY", "STANDBY"},
		{"STANDBY_Y", "STANDBY_Y"},
		{"SLEEP", "SLEEP"},
	}
	// Test via the SmartctlFn stub injecting known states through the poller
	// rather than calling the unexported normalize directly.
	for _, tc := range cases {
		out := make(chan poller.Transition, 4)
		// Two polls: first establishes baseline, second triggers transition if different
		p := poller.New("/dev/sdb", 5*time.Millisecond,
			stubSmartctl([]string{"STANDBY", tc.input}), nil, out)
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		go p.Run(ctx)
		<-ctx.Done()
		cancel()
		if len(out) == 0 {
			continue // no transition means input == "STANDBY" after normalization
		}
		tr := <-out
		if tr.To != tc.want {
			t.Errorf("input %q: want normalized %q, got %q", tc.input, tc.want, tr.To)
		}
	}
}
