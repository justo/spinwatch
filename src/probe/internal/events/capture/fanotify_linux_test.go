//go:build linux

package capture

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"github.com/justo/spinwatch/src/probe/internal/events"
	"golang.org/x/sys/unix"
)

func newTestRunner() *Runner {
	buf := events.NewBuffer(100)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewRunner(buf, nil, nil, nil, log)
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

// --- mount table ---

// TestNewRunnerSetsMountTable verifies the startup-discovered table is
// installed at construction and exposed via WatchPaths/MountTable, before any
// mount-change rediscovery has run.
func TestNewRunnerSetsMountTable(t *testing.T) {
	buf := events.NewBuffer(10)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	table := map[string]string{"/mnt/tank": "tank", "/mnt/pool2": "pool2"}
	r := NewRunner(buf, table, nil, nil, log)

	paths := r.WatchPaths()
	if len(paths) != 2 || paths[0] != "/mnt/pool2" || paths[1] != "/mnt/tank" {
		t.Errorf("WatchPaths() = %v, want sorted [/mnt/pool2 /mnt/tank]", paths)
	}
	mt := r.MountTable()
	if len(mt) != 2 || mt["/mnt/tank"] != "tank" || mt["/mnt/pool2"] != "pool2" {
		t.Errorf("MountTable() = %v, want copy of input table", mt)
	}
}

// --- mount changes reach the watch paths ---

// TestRunRemarksOnMountChange runs the real listener against a real tmpfs
// mount and asserts the watch paths follow the mount table. It covers the seam
// the unit tests cannot: watcher signal → rediscovery → marks. Needs
// CAP_SYS_ADMIN for both fanotify and mount, so it skips without them.
func TestRunRemarksOnMountChange(t *testing.T) {
	if err := Supported(); err != nil {
		t.Skipf("fanotify unavailable: %v", err)
	}
	base := t.TempDir()
	dataset := t.TempDir()
	if err := unix.Mount("tmpfs", dataset, "tmpfs", 0, ""); err != nil {
		t.Skipf("cannot mount tmpfs (need CAP_SYS_ADMIN): %v", err)
	}
	// Unmounted again before the Runner starts: the startup table is what
	// NewRunner was given, and only a change after that triggers rediscovery.
	if err := unix.Unmount(dataset, 0); err != nil {
		t.Fatalf("unmount: %v", err)
	}
	mounted := false
	t.Cleanup(func() {
		if mounted {
			unix.Unmount(dataset, 0)
		}
	})

	// Stands in for DiscoverDatasets: base is always mounted-and-watched, the
	// dataset appears only while its tmpfs is mounted.
	rediscover := func() map[string]string {
		table := map[string]string{base: "tank"}
		info, err := os.ReadFile("/proc/self/mountinfo")
		if err == nil && strings.Contains(string(info), dataset+" ") {
			table[dataset] = "tank/dataset"
		}
		return table
	}

	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	r := NewRunner(events.NewBuffer(10), map[string]string{base: "tank"}, rediscover, nil, log)
	r.mountPollInterval, r.watchedFSType = testPollInterval, testFSType

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- r.Run(ctx) }()
	// Run takes the watcher's baseline view of the mount table; a mount racing
	// that is already in the baseline and is never reported as a change.
	time.Sleep(500 * time.Millisecond)

	if err := unix.Mount("tmpfs", dataset, "tmpfs", 0, ""); err != nil {
		t.Fatalf("mount: %v", err)
	}
	mounted = true
	waitForPath(t, r, dataset, true, "after mounting a dataset")

	if err := unix.Unmount(dataset, 0); err != nil {
		t.Fatalf("unmount: %v", err)
	}
	mounted = false
	waitForPath(t, r, dataset, false, "after unmounting it again")

	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("Run returned %v, want nil on cancellation", err)
		}
	case <-time.After(2 * time.Second):
		t.Error("Run did not return after cancellation")
	}
}

func waitForPath(t *testing.T, r *Runner, path string, want bool, when string) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		found := false
		for _, p := range r.WatchPaths() {
			if p == path {
				found = true
				break
			}
		}
		if found == want {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("watch paths %v: want %s present=%v %s", r.WatchPaths(), path, want, when)
}
