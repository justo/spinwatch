//go:build linux && amd64

package ebpf

import (
	"bytes"
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestRuntimeWriterHooksOnZFS(t *testing.T) {
	dir, name := os.Getenv("SPINWATCH_EBPF_DIR"), os.Getenv("SPINWATCH_EBPF_DATASET")
	if dir == "" || name == "" {
		t.Skip("set SPINWATCH_EBPF_DIR and SPINWATCH_EBPF_DATASET to run on a ZFS dataset")
	}
	c := openOrSkip(t, Config{})
	ds := watch(t, c, dir, name)
	file, err := os.CreateTemp(dir, "spinwatch-writer-")
	must(t, err)
	defer os.Remove(file.Name())
	defer file.Close()
	c.Drain()

	work := func() {
		for i := range 32 {
			block := make([]byte, 4096)
			block[0] = byte(i)
			_, err := file.WriteAt(block, int64(i*len(block)))
			must(t, err)
			_, err = file.ReadAt(block, int64(i*len(block)))
			must(t, err)
		}
	}
	// Writer rows wait for the pool's first sync after writers start.
	firstSync := func() {
		t.Helper()
		pool, _, _ := strings.Cut(name, "/")
		if out, err := exec.Command("zpool", "sync", pool).CombinedOutput(); err != nil {
			t.Fatalf("zpool sync: %v: %s", err, out)
		}
	}
	check := func(snap Snapshot, wantWriter bool) {
		t.Helper()
		me := uint32(os.Getpid())
		var reads, writes, commits uint64
		for _, row := range snap.Activity {
			if row.TGID == me && row.Dataset == ds {
				if row.Op == OpRead {
					reads += row.Events
				} else {
					writes += row.Events
				}
			}
		}
		for _, row := range snap.TxgWriters {
			if row.TGID == me && row.Dataset == ds {
				commits += row.Commits
			}
		}
		if reads != 32 || writes != 32 || (commits > 0) != wantWriter {
			t.Fatalf("read=%d write=%d writer commits=%d; want 32 of each baseline op, writer=%v", reads, writes, commits, wantWriter)
		}
		for _, stream := range []Stream{StreamActivity, StreamDiskReads, StreamTxgSyncs, StreamExecs} {
			if snap.Through[stream].IsZero() || snap.Errors[stream] != nil || snap.Dropped[stream] != 0 {
				t.Fatalf("baseline stream %s lost coverage", stream)
			}
		}
	}

	work()
	check(c.Drain(), false)
	c.SetTxgWriters(true)
	if r := c.Report(); r.WriterState != WriterOn || len(r.ReturnProbes) != returnHooks(r, partReturns, partTxg) {
		t.Fatalf("writer hooks not attached: state=%s reason=%s return hooks=%d, want %d",
			r.WriterState, r.WriterReason, len(r.ReturnProbes), returnHooks(r, partReturns, partTxg))
	}
	firstSync()
	work()
	check(c.Drain(), true)

	work()
	c.SetTxgWriters(false)
	if r := c.Report(); r.WriterState != WriterOff || len(r.ReturnProbes) != 0 {
		t.Fatalf("writer hooks not detached: state=%s reason=%s return hooks=%d", r.WriterState, r.WriterReason, len(r.ReturnProbes))
	}
	check(c.Drain(), true)
	work()
	must(t, unix.Syncfs(int(file.Fd())))
	check(c.Drain(), false)
	c.SetTxgWriters(true)
	firstSync()
	work()
	check(c.Drain(), true)
}

// A child started during Off briefly holds copies of the probe's perf FDs, so removals can fail with EBUSY.
func TestReturnProbesAreRemovedWhileChildrenStart(t *testing.T) {
	if os.Getenv("SPINWATCH_EBPF_DIR") == "" {
		t.Skip("set SPINWATCH_EBPF_DIR on a ZFS system to toggle real return probes")
	}
	before := returnEvents(t)
	c := openOrSkip(t, Config{})
	busy := 0
	remove := c.removeEvent
	c.removeEvent = func(event string) error {
		err := remove(event)
		if err != nil {
			busy++
		}
		return err
	}

	var stop atomic.Bool
	var children sync.WaitGroup
	for range 2 {
		children.Go(func() {
			for !stop.Load() {
				_ = exec.Command("/bin/true").Run()
			}
		})
	}
	defer children.Wait()
	defer stop.Store(true)

	for i := range 50 {
		c.SetTxgWriters(true)
		if r := c.Report(); r.WriterState != WriterOn {
			t.Fatalf("toggle %d: on gave %s %q", i, r.WriterState, r.WriterReason)
		}
		c.Drain()
		c.SetTxgWriters(false)
		c.Drain()
		if r := c.Report(); r.WriterState != WriterOff {
			t.Fatalf("toggle %d: off gave %s %q", i, r.WriterState, r.WriterReason)
		}
	}
	for tries := 0; c.Report().WriterReason != ""; tries++ {
		if tries == 10 {
			t.Fatalf("removals never finished: %s", c.Report().WriterReason)
		}
		time.Sleep(100 * time.Millisecond)
		c.Drain()
	}
	must(t, c.Close())
	t.Logf("%d removals needed a retry", busy)
	if after := returnEvents(t); after != before {
		t.Errorf("%d SpinWatch return probes registered, %d before the test", after, before)
	}
}

func returnEvents(t *testing.T) int {
	t.Helper()
	tracefs, err := openDetachedTraceFS()
	must(t, err)
	defer tracefs.Close()
	events, err := readTraceFile(tracefs, "kprobe_events")
	must(t, err)
	return strings.Count(string(events), ":spinwatch_")
}

func TestOpenRemovesEventsAKilledProbeLeftAndKeepsARunningOnes(t *testing.T) {
	running := openOrSkip(t, Config{TxgWriters: true})
	kept := returnEvents(t)
	if kept == 0 {
		t.Fatal("the running capture registered no return events")
	}
	for range 3 {
		must(t, writeTraceProbe(running.tracefs, "r256:spinwatch_"+rand.Text()+"/ret zpl_iter_read"))
	}
	openOrSkip(t, Config{})
	if n := returnEvents(t); n != kept {
		t.Errorf("%d return events after the second Open, want the running capture's %d", n, kept)
	}
	if r := running.Report(); r.WriterState != WriterOn {
		t.Errorf("running capture's writers %s: %s", r.WriterState, r.WriterReason)
	}
}

// A copy_file_range that cannot clone reads and writes inside its own call. The nested write must be
// the verified writer, and replacing the outer call's stash entry must not count as a lost return.
func TestCopyFallbackKeepsItsWriterOnZFS(t *testing.T) {
	dir, name := os.Getenv("SPINWATCH_EBPF_DIR"), os.Getenv("SPINWATCH_EBPF_DATASET")
	if dir == "" || name == "" {
		t.Skip("set SPINWATCH_EBPF_DIR and SPINWATCH_EBPF_DATASET to run on a ZFS dataset")
	}
	c := openOrSkip(t, Config{})
	if symbolOf(c.Report(), HookCopyRange) == "" {
		t.Skip("copy_range hook not attached on this kernel")
	}
	ds := watch(t, c, dir, name)
	c.SetTxgWriters(true)
	if r := c.Report(); r.WriterState != WriterOn {
		t.Fatalf("writers %s: %s", r.WriterState, r.WriterReason)
	}

	const copies, length, offset = 20, 64 << 10, 1 // a clone must start on a block boundary
	content := make([]byte, offset+length)
	_, err := rand.Read(content)
	must(t, err)
	work, err := os.MkdirTemp(dir, "spinwatch-copy-")
	must(t, err)
	t.Cleanup(func() { os.RemoveAll(work) })
	must(t, os.WriteFile(filepath.Join(work, "src"), content, 0o600))
	src, err := os.Open(filepath.Join(work, "src"))
	must(t, err)
	defer src.Close()
	dst, err := os.Create(filepath.Join(work, "dst"))
	must(t, err)
	defer dst.Close()
	c.Drain()

	for i := range copies {
		from, to := int64(offset), int64(i*length)
		n, err := unix.CopyFileRange(int(src.Fd()), &from, int(dst.Fd()), &to, length, 0)
		must(t, err)
		if n != length {
			t.Fatalf("copy %d: %d of %d bytes", i, n, length)
		}
	}

	me := uint32(os.Getpid())
	var calls, writes, commits uint64
	// Writer rows wait for the pool's first sync.
	for until := time.Now().Add(30 * time.Second); commits == 0 && time.Now().Before(until); {
		unix.Sync()
		snap := c.Drain()
		calls += snap.HookCalls[HookCopyRange]
		for _, row := range snap.Activity {
			if row.TGID == me && row.Dataset == ds && row.Op == OpWrite {
				writes += row.Events
			}
		}
		for _, row := range snap.TxgWriters {
			if row.TGID != me || row.Dataset != ds {
				continue
			}
			if !row.Verified {
				t.Errorf("unverified writer for TXG %d", row.Txg)
			}
			commits += row.Commits
		}
		if n := snap.Drops[DropMetaCallUnpaired] + snap.Drops[DropRWCallUnpaired]; n != 0 || snap.Dropped[StreamTxgWriters] != 0 {
			t.Errorf("%d unpaired calls, %d writer events dropped", n, snap.Dropped[StreamTxgWriters])
		}
		if commits == 0 {
			time.Sleep(250 * time.Millisecond)
		}
	}
	t.Logf("%d copy_file_range calls, %d write events and %d commits by us", calls, writes, commits)
	if calls < copies || writes < 2*copies {
		t.Errorf("%d copy_file_range calls and %d write events: the copies did not fall back", calls, writes)
	}
	if commits == 0 {
		t.Error("no verified writer for the fallback copies")
	}
	got, err := os.ReadFile(dst.Name())
	must(t, err)
	if !bytes.Equal(got, bytes.Repeat(content[offset:], copies)) {
		t.Error("the copies differ from their source")
	}
}
