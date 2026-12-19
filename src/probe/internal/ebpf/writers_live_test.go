//go:build linux && amd64

package ebpf

import (
	"io"
	"os"
	"os/exec"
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
	if r := c.Report(); r.WriterState != WriterOn || len(r.ReturnProbes) != 10 {
		t.Fatalf("writer hooks not attached: state=%s reason=%s return hooks=%d", r.WriterState, r.WriterReason, len(r.ReturnProbes))
	}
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
	fd, err := unix.Openat(int(tracefs.Fd()), "kprobe_events", unix.O_RDONLY|unix.O_CLOEXEC, 0)
	must(t, err)
	f := os.NewFile(uintptr(fd), "kprobe_events")
	defer f.Close()
	events, err := io.ReadAll(f)
	must(t, err)
	return strings.Count(string(events), ":spinwatch_")
}
