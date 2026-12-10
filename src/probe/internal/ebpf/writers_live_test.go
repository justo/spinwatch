//go:build linux && amd64

package ebpf

import (
	"os"
	"testing"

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
	if r := c.Report(); r.WriterState != WriterPartial || len(r.ReturnProbes) != 10 {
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
