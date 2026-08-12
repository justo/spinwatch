//go:build linux

package capture

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"
	"unsafe"

	"github.com/justo/spinwatch/src/probe/internal/events"
	"golang.org/x/sys/unix"
)

func newTestRunner() *Runner {
	buf := events.NewBuffer(100)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewRunner(buf, nil, nil, log)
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

// --- mount table is fixed at construction ---

// TestNewRunnerSetsMountTable verifies the startup-discovered table is
// installed at construction and exposed via WatchPaths/MountTable, since Run
// no longer performs any discovery.
func TestNewRunnerSetsMountTable(t *testing.T) {
	buf := events.NewBuffer(10)
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	table := map[string]string{"/mnt/tank": "tank", "/mnt/pool2": "pool2"}
	r := NewRunner(buf, table, nil, log)

	paths := r.WatchPaths()
	if len(paths) != 2 || paths[0] != "/mnt/pool2" || paths[1] != "/mnt/tank" {
		t.Errorf("WatchPaths() = %v, want sorted [/mnt/pool2 /mnt/tank]", paths)
	}
	mt := r.MountTable()
	if len(mt) != 2 || mt["/mnt/tank"] != "tank" || mt["/mnt/pool2"] != "pool2" {
		t.Errorf("MountTable() = %v, want copy of input table", mt)
	}
}
