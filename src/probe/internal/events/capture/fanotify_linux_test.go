//go:build linux

package capture

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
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
	useTestMounts(r)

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
	useTestMounts(r)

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

func useTestMounts(r *Runner) {
	r.mountPollInterval, r.watchedFSType, r.watchedFSMagic, r.mountinfoPath = testPollInterval, testFSType, unix.TMPFS_MAGIC, "/proc/self/mountinfo"
}

// The container's own root resolves under FAN_MARK_FILESYSTEM too, and would
// watch the image rather than the pool (#390).
func TestMarkSkipsPathOfAnotherFSType(t *testing.T) {
	r := newTestRunner()
	if r.mark(-1, "/proc") {
		t.Error("mark(/proc) = true, want a non-zfs path skipped before fanotify_mark")
	}
	if r.mark(-1, filepath.Join(t.TempDir(), "missing")) {
		t.Error("mark(missing path) = true, want false")
	}
}

// A pool switched off in core is unmarked, not only dropped from WatchPaths.
func TestExcludePoolsUnmarks(t *testing.T) {
	if err := Supported(); err != nil {
		t.Skipf("fanotify unavailable: %v", err)
	}
	dataset := t.TempDir()
	if err := unix.Mount("tmpfs", dataset, "tmpfs", 0, ""); err != nil {
		t.Skipf("cannot mount tmpfs (need CAP_SYS_ADMIN): %v", err)
	}
	table := map[string]string{dataset: "tank/dataset"}
	buf := events.NewBuffer(100)
	r := NewRunner(buf, table, func() map[string]string { return table }, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	useTestMounts(r)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done; unix.Unmount(dataset, 0) })

	write := func() {
		if err := os.WriteFile(filepath.Join(dataset, "f"), []byte("x"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		write()
		if got, _ := buf.Drain(0, []string{dataset}); len(got) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("no event before exclusion: the path was never marked")
		}
		time.Sleep(50 * time.Millisecond)
	}

	r.ExcludePools(map[string]bool{"tank": true})
	waitForPath(t, r, dataset, false, "after excluding its pool")
	time.Sleep(300 * time.Millisecond)
	_, since := buf.Drain(0, []string{dataset})
	write()
	time.Sleep(500 * time.Millisecond)
	if got, _ := buf.Drain(since, []string{dataset}); len(got) > 0 {
		t.Errorf("events after exclusion = %d, want none: the mark was not removed", len(got))
	}
}

func rawEvent(meta unix.FanotifyEventMetadata) []byte {
	return (*[unsafe.Sizeof(meta)]byte)(unsafe.Pointer(&meta))[:]
}

func fdIsOpen(fd int) bool {
	_, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
	return err == nil
}

func TestProcessEventsCountsQueueOverflow(t *testing.T) {
	r := newTestRunner()
	overflow := rawEvent(unix.FanotifyEventMetadata{
		Event_len: uint32(unsafe.Sizeof(unix.FanotifyEventMetadata{})),
		Vers:      unix.FANOTIFY_METADATA_VERSION,
		Mask:      unix.FAN_Q_OVERFLOW,
		Fd:        -1,
	})
	if err := r.processEvents(overflow); err != nil {
		t.Fatalf("processEvents: %v", err)
	}
	if got := r.buf.Overflows(); got != 1 {
		t.Errorf("Overflows() = %d, want 1", got)
	}
	if got := r.buf.Count(); got != 0 {
		t.Errorf("an overflow record added %d events", got)
	}
}

func TestProcessEventsFailsOnAShortRecordAndClosesItsFd(t *testing.T) {
	file := filepath.Join(t.TempDir(), "a")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	fd, err := unix.Open(file, unix.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	r := newTestRunner()
	short := rawEvent(unix.FanotifyEventMetadata{
		Event_len: 4,
		Vers:      unix.FANOTIFY_METADATA_VERSION,
		Mask:      unix.FAN_ACCESS,
		Fd:        int32(fd),
		Pid:       int32(os.Getpid()),
	})
	if err := r.processEvents(short); err == nil {
		t.Error("processEvents accepted a record shorter than its metadata")
	}
	if fdIsOpen(fd) {
		unix.Close(fd)
		t.Error("the short record's fd was left open")
	}
}

func TestProcessEventsFailsOnAnUnknownMetadataVersion(t *testing.T) {
	r := newTestRunner()
	data := fakeEvent(t, filepath.Join(t.TempDir()), unix.FAN_ACCESS)
	meta := (*unix.FanotifyEventMetadata)(unsafe.Pointer(&data[0]))
	meta.Vers = unix.FANOTIFY_METADATA_VERSION + 1
	defer unix.Close(int(meta.Fd))
	if err := r.processEvents(data); err == nil {
		t.Error("processEvents accepted an unknown metadata version")
	}
	if r.buf.Count() != 0 {
		t.Error("an unparseable record reached the buffer")
	}
}

// A walk that only lists directories reads no file, and still has to show up.
func TestRunReportsAScanAsFewListEvents(t *testing.T) {
	if err := Supported(); err != nil {
		t.Skipf("fanotify unavailable: %v", err)
	}
	dataset := t.TempDir()
	if err := unix.Mount("tmpfs", dataset, "tmpfs", 0, ""); err != nil {
		t.Skipf("cannot mount tmpfs (need CAP_SYS_ADMIN): %v", err)
	}
	sub := filepath.Join(dataset, "media")
	const scanned = 50
	for i := range scanned {
		if err := os.MkdirAll(filepath.Join(sub, strconv.Itoa(i)), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	buf := events.NewBuffer(1000)
	r := NewRunner(buf, map[string]string{dataset: "tank/dataset"}, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	useTestMounts(r)
	r.listings = newListings(300 * time.Millisecond)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done; unix.Unmount(dataset, 0) })

	waitForList := func(poke func(), match func(events.Event) bool) []events.Event {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			poke()
			got, _ := buf.Drain(0, []string{dataset})
			if slices.ContainsFunc(got, match) {
				return got
			}
			time.Sleep(20 * time.Millisecond)
		}
		got, _ := buf.Drain(0, []string{dataset})
		t.Fatalf("no matching list event; got %+v", got)
		return nil
	}
	// The mark goes on asynchronously, so list until the first read shows.
	listSub := func() {
		if _, err := os.ReadDir(sub); err != nil {
			t.Fatalf("readdir: %v", err)
		}
	}
	waitForList(listSub, func(e events.Event) bool { return e.Op == "list" && e.Path == sub && e.Dirs == 1 })
	for i := range scanned {
		if _, err := os.ReadDir(filepath.Join(sub, strconv.Itoa(i))); err != nil {
			t.Fatal(err)
		}
	}
	got := waitForList(func() {}, func(e events.Event) bool { return e.Op == "list" && e.Dirs >= scanned })
	lists := slices.DeleteFunc(got, func(e events.Event) bool { return e.Op != "list" })
	if len(lists) > 6 {
		t.Errorf("a %d-directory scan made %d list events, want a handful", scanned, len(lists))
	}
}

// A sensor restarted after an error must mark what was mounted while it was
// down: the new baseline already holds that mount, so no change reports it.
func TestRunRestartMarksMountsMadeWhileStopped(t *testing.T) {
	if err := Supported(); err != nil {
		t.Skipf("fanotify unavailable: %v", err)
	}
	base := t.TempDir()
	dataset := t.TempDir()
	rediscover := func() map[string]string {
		table := map[string]string{base: "tank"}
		info, err := os.ReadFile("/proc/self/mountinfo")
		if err == nil && strings.Contains(string(info), dataset+" ") {
			table[dataset] = "tank/dataset"
		}
		return table
	}
	buf := events.NewBuffer(100)
	r := NewRunner(buf, map[string]string{base: "tank"}, rediscover, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	useTestMounts(r)
	r.mountPollInterval = time.Hour

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	time.Sleep(300 * time.Millisecond)
	cancel()
	<-done

	if err := unix.Mount("tmpfs", dataset, "tmpfs", 0, ""); err != nil {
		t.Skipf("cannot mount tmpfs (need CAP_SYS_ADMIN): %v", err)
	}
	ctx, cancel = context.WithCancel(context.Background())
	done = make(chan struct{})
	go func() { r.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done; unix.Unmount(dataset, 0) })

	waitForPath(t, r, dataset, true, "after a restart")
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
	t.Fatalf("%s is listed but was never marked after the restart", dataset)
}
