//go:build linux

package capture

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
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

// TestNewRunnerSetsMountTable verifies the startup table is installed at
// construction, before any mount-change rediscovery has run.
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

// TestRunRemarksOnMountChange covers the seam the unit tests cannot: watcher
// signal → rediscovery → marks. Skips without CAP_SYS_ADMIN.
func TestRunRemarksOnMountChange(t *testing.T) {
	if err := Supported(); err != nil {
		t.Skipf("fanotify unavailable: %v", err)
	}
	base := t.TempDir()
	dataset := t.TempDir()
	if err := unix.Mount("tmpfs", dataset, "tmpfs", 0, ""); err != nil {
		t.Skipf("cannot mount tmpfs (need CAP_SYS_ADMIN): %v", err)
	}
	// Unmounted before the Runner starts: only a later change rediscovers.
	if err := unix.Unmount(dataset, 0); err != nil {
		t.Fatalf("unmount: %v", err)
	}
	mounted := false
	t.Cleanup(func() {
		if mounted {
			unix.Unmount(dataset, 0)
		}
	})

	// Stands in for DiscoverDatasets, keyed on whether the tmpfs is mounted.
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
	r.mountPollInterval, r.watchedFSType, r.hostProc = testPollInterval, testFSType, "/proc/self"

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- r.Run(ctx) }()
	// A mount racing Run's baseline is baked into it, never reported.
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

// A pool discovered after Run has started (#231) has to be marked, not only
// listed: WatchPaths reporting a path says nothing about whether it is marked.
func TestResyncMarksPathsDiscoveredAfterStart(t *testing.T) {
	if err := Supported(); err != nil {
		t.Skipf("fanotify unavailable: %v", err)
	}
	dataset := t.TempDir()
	if err := unix.Mount("tmpfs", dataset, "tmpfs", 0, ""); err != nil {
		t.Skipf("cannot mount tmpfs (need CAP_SYS_ADMIN): %v", err)
	}

	var discovered atomic.Bool
	rediscover := func() map[string]string {
		if !discovered.Load() {
			return nil
		}
		return map[string]string{dataset: "tank/dataset"}
	}
	buf := events.NewBuffer(100)
	r := NewRunner(buf, nil, rediscover, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	r.mountPollInterval, r.watchedFSType, r.hostProc = testPollInterval, testFSType, "/proc/self"

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	// Queued events pin the tmpfs, so Run has to be gone before the unmount.
	t.Cleanup(func() { cancel(); <-done; unix.Unmount(dataset, 0) })
	// Past Run's initial marks, so only Resync can put this one on.
	time.Sleep(500 * time.Millisecond)

	discovered.Store(true)
	r.Resync()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if err := os.WriteFile(filepath.Join(dataset, "f"), []byte("x"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		if got, _ := buf.Drain(0, []string{dataset}); len(got) > 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("no event under %s: watch paths %v, but the path was never marked", dataset, r.WatchPaths())
}

// The production shape (#249): the filesystem is mounted only in another mount
// namespace — the host's — and is marked through that namespace's /proc root.
func TestMarksAFilesystemMountedOnlyInTheHostNamespace(t *testing.T) {
	if err := Supported(); err != nil {
		t.Skipf("fanotify unavailable: %v", err)
	}
	dataset := t.TempDir()
	host := startHostNamespace(t, dataset)

	buf := events.NewBuffer(100)
	r := NewRunner(buf, map[string]string{dataset: "tank"}, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	r.hostProc = fmt.Sprintf("/proc/%d", host.tid)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	time.Sleep(500 * time.Millisecond)

	want := filepath.Join(dataset, "f")
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		host.do(func() error { return os.WriteFile(want, []byte("x"), 0o600) })
		if got, _ := buf.Drain(0, []string{dataset}); len(got) > 0 {
			if got[0].Path != want {
				t.Fatalf("event path = %q, want the host's %q", got[0].Path, want)
			}
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("no event from a filesystem marked through the host namespace")
}

type hostNamespace struct {
	tid int
	run chan func() error
}

func (h hostNamespace) do(fn func() error) {
	h.run <- fn
}

// startHostNamespace stands a locked OS thread up in its own mount namespace
// with a tmpfs at dir that the rest of the process cannot see.
func startHostNamespace(t *testing.T, dir string) hostNamespace {
	t.Helper()
	h := hostNamespace{run: make(chan func() error)}
	ready := make(chan error, 1)
	tids := make(chan int, 1)
	release := make(chan struct{})
	var worker func()
	worker = func() {
		runtime.LockOSThread()
		if unix.Gettid() == unix.Getpid() {
			// /proc/self names the main thread, so it must stay in the test's
			// namespace; holding it sends the next goroutine elsewhere.
			go worker()
			<-release
			runtime.UnlockOSThread()
			return
		}
		// Never unlocked: the thread dies with the goroutine, namespace and all.
		err := unix.Unshare(unix.CLONE_NEWNS)
		if err == nil {
			err = unix.Mount("", "/", "", unix.MS_REC|unix.MS_PRIVATE, "")
		}
		if err == nil {
			err = unix.Mount("tmpfs", dir, "tmpfs", 0, "")
		}
		tids <- unix.Gettid()
		ready <- err
		if err != nil {
			return
		}
		for fn := range h.run {
			if err := fn(); err != nil {
				t.Errorf("in host namespace: %v", err)
			}
		}
	}
	go worker()
	t.Cleanup(func() { close(release) })
	h.tid = <-tids
	if err := <-ready; err != nil {
		t.Skipf("cannot set up a second mount namespace (need CAP_SYS_ADMIN): %v", err)
	}
	t.Cleanup(func() { close(h.run) })
	if info, err := os.ReadFile("/proc/self/mountinfo"); err == nil && strings.Contains(string(info), dir+" ") {
		t.Fatal("the tmpfs leaked into the test's own mount namespace")
	}
	return h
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
