//go:build linux

package capture

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/justo/spinwatch/probe/internal/events"
)

func newTestRunner() *Runner {
	buf := events.NewBuffer(100)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewRunner(buf, func() []string { return nil }, nil, log)
}

// --- pathsEqual ---

func TestPathsEqual(t *testing.T) {
	tests := []struct {
		name string
		a, b []string
		want bool
	}{
		{"both nil", nil, nil, true},
		{"both empty", []string{}, []string{}, true},
		{"nil and empty", nil, []string{}, true},
		{"same single", []string{"/mnt/tank"}, []string{"/mnt/tank"}, true},
		{"same order", []string{"/mnt/tank", "/mnt/pool2"}, []string{"/mnt/tank", "/mnt/pool2"}, true},
		{"different order", []string{"/mnt/pool2", "/mnt/tank"}, []string{"/mnt/tank", "/mnt/pool2"}, true},
		{"different lengths", []string{"/mnt/tank"}, []string{"/mnt/tank", "/mnt/pool2"}, false},
		{"different elements", []string{"/mnt/tank", "/mnt/pool2"}, []string{"/mnt/tank", "/mnt/other"}, false},
		{"duplicates match", []string{"/mnt/tank", "/mnt/tank"}, []string{"/mnt/tank", "/mnt/tank"}, true},
		{"duplicates mismatch", []string{"/mnt/tank", "/mnt/tank"}, []string{"/mnt/tank", "/mnt/pool2"}, false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := pathsEqual(tc.a, tc.b); got != tc.want {
				t.Errorf("pathsEqual(%v, %v) = %v, want %v", tc.a, tc.b, got, tc.want)
			}
		})
	}
}

// pathsEqual must not mutate its inputs.
func TestPathsEqualNoMutation(t *testing.T) {
	a := []string{"/mnt/z", "/mnt/a"}
	b := []string{"/mnt/a", "/mnt/z"}
	pathsEqual(a, b)
	if a[0] != "/mnt/z" || a[1] != "/mnt/a" {
		t.Errorf("pathsEqual mutated a: got %v", a)
	}
	if b[0] != "/mnt/a" || b[1] != "/mnt/z" {
		t.Errorf("pathsEqual mutated b: got %v", b)
	}
}

// --- watchMountInfo ---

// TestWatchMountInfoBadPath verifies the watcher returns cleanly when the
// target file cannot be opened, rather than blocking or panicking.
func TestWatchMountInfoBadPath(t *testing.T) {
	r := newTestRunner()
	ch := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		r.watchMountInfo(context.Background(), ch, "/nonexistent/path/mountinfo")
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("watchMountInfo did not return after failing to open file")
	}
}

// TestWatchMountInfoCancellation verifies the watcher exits promptly when its
// context is cancelled. The poll timeout is 250 ms, so we allow 1 s.
func TestWatchMountInfoCancellation(t *testing.T) {
	r := newTestRunner()
	ctx, cancel := context.WithCancel(context.Background())
	ch := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		r.watchMountInfo(ctx, ch, "/proc/self/mountinfo")
		close(done)
	}()
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("watchMountInfo did not return after context cancellation")
	}
}
