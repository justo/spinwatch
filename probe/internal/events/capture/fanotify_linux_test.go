//go:build linux

package capture

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"
	"unsafe"

	"github.com/justo/spinwatch/probe/internal/events"
	"golang.org/x/sys/unix"
)

func newTestRunner() *Runner {
	buf := events.NewBuffer(100)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewRunner(buf, func() map[string]string { return nil }, nil, log)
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

// --- processEvents ---

// fakeEvent builds a raw fanotify metadata record for a freshly-opened fd on
// path. processEvents closes the fd, so each call opens its own.
func fakeEvent(t *testing.T, path string, mask uint64) []byte {
	t.Helper()
	fd, err := unix.Open(path, unix.O_RDONLY, 0)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	meta := unix.FanotifyEventMetadata{
		Event_len: uint32(unsafe.Sizeof(unix.FanotifyEventMetadata{})),
		Vers:      unix.FANOTIFY_METADATA_VERSION,
		Mask:      mask,
		Fd:        int32(fd),
		Pid:       int32(os.Getpid()),
	}
	return (*[unsafe.Sizeof(meta)]byte)(unsafe.Pointer(&meta))[:]
}

func TestProcessEventsOpAndCoalescing(t *testing.T) {
	dir := t.TempDir()
	fileA := filepath.Join(dir, "a")
	fileB := filepath.Join(dir, "b")
	for _, p := range []string{fileA, fileB} {
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	r := newTestRunner()

	// Three sequential reads of the same file collapse to one event.
	for i := 0; i < 3; i++ {
		r.processEvents(fakeEvent(t, fileA, unix.FAN_ACCESS))
	}
	if got := r.buf.Count(); got != 1 {
		t.Fatalf("after 3 reads of one file: buffer count = %d, want 1", got)
	}

	// A write to the same file is a different op — not coalesced.
	r.processEvents(fakeEvent(t, fileA, unix.FAN_MODIFY))
	// A read of a different file is not coalesced either.
	r.processEvents(fakeEvent(t, fileB, unix.FAN_ACCESS))
	if got := r.buf.Count(); got != 3 {
		t.Fatalf("after write + different-file read: buffer count = %d, want 3", got)
	}

	evts := r.buf.Query(time.Now(), time.Minute, []string{dir})
	if len(evts) != 3 {
		t.Fatalf("query returned %d events, want 3", len(evts))
	}
	// Query returns newest-first: fileB read, fileA write, fileA read.
	wantOps := []string{"read", "write", "read"}
	for i, want := range wantOps {
		if evts[i].Op != want {
			t.Errorf("event %d: op = %q, want %q (path %s)", i, evts[i].Op, want, evts[i].Path)
		}
	}
	// A merged kernel record with both bits classifies as write.
	r.processEvents(fakeEvent(t, fileB, unix.FAN_ACCESS|unix.FAN_MODIFY))
	evts = r.buf.Query(time.Now(), time.Minute, []string{fileB})
	if len(evts) != 2 || evts[0].Op != "write" {
		t.Fatalf("merged-mask event: got %d events, first op %q; want 2 events, first op \"write\"", len(evts), evts[0].Op)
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
