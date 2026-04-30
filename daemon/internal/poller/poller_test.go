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

	// Expect two transitions: ""→STANDBY_Z (startup) and STANDBY_Z→ACTIVE
	if len(out) < 2 {
		t.Fatalf("expected 2 transitions, got %d", len(out))
	}
	first := <-out
	if first.From != "" || first.To != "STANDBY_Z" {
		t.Errorf("expected startup transition ''→STANDBY_Z, got %q→%q", first.From, first.To)
	}
	second := <-out
	if second.From != "STANDBY_Z" || second.To != "ACTIVE" {
		t.Errorf("expected STANDBY_Z→ACTIVE, got %q→%q", second.From, second.To)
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

	// Expect 3 transitions: ""→IDLE_B, IDLE_B→IDLE_C, IDLE_C→STANDBY_Z
	if len(out) < 3 {
		t.Fatalf("expected at least 3 transitions, got %d", len(out))
	}
	<-out // discard startup transition ""→IDLE_B
	second := <-out
	if second.From != "IDLE_B" || second.To != "IDLE_C" {
		t.Errorf("expected IDLE_B→IDLE_C, got %q→%q", second.From, second.To)
	}
}

func TestNoTransitionWhenStateUnchanged(t *testing.T) {
	out := make(chan poller.Transition, 4)
	p := poller.New("/dev/sdb", 10*time.Millisecond, stubSmartctl([]string{"IDLE_B", "IDLE_B", "IDLE_B"}), nil, out)

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()
	go p.Run(ctx)
	<-ctx.Done()

	// Only the startup ""→IDLE_B transition should fire; subsequent identical polls are silent.
	if len(out) != 1 {
		t.Errorf("expected exactly 1 transition (startup), got %d", len(out))
	}
	tr := <-out
	if tr.From != "" || tr.To != "IDLE_B" {
		t.Errorf("expected startup ''→IDLE_B, got %q→%q", tr.From, tr.To)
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
	// Each device should have emitted 2 transitions: startup ""→first, then first→second
	for _, dev := range devices {
		if seen[dev] != 2 {
			t.Errorf("device %s: expected 2 transitions, got %d", dev, seen[dev])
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
	// Test via the SmartctlFn stub: first poll is "STANDBY" (baseline), second is tc.input.
	// We skip the startup ""→STANDBY transition and look for the STANDBY→normalized transition.
	for _, tc := range cases {
		out := make(chan poller.Transition, 4)
		p := poller.New("/dev/sdb", 5*time.Millisecond,
			stubSmartctl([]string{"STANDBY", tc.input}), nil, out)
		ctx, cancel := context.WithTimeout(context.Background(), 60*time.Millisecond)
		go p.Run(ctx)
		<-ctx.Done()
		cancel()

		// Drain; find the non-startup transition (From != "")
		var normalized string
		found := false
		for len(out) > 0 {
			tr := <-out
			if tr.From != "" {
				normalized = tr.To
				found = true
			}
		}
		if !found {
			normalized = "STANDBY" // no state change means tc.input normalized to "STANDBY"
		}
		if normalized != tc.want {
			t.Errorf("input %q: want normalized %q, got %q", tc.input, tc.want, normalized)
		}
	}
}
