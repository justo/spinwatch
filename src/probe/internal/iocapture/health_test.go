package iocapture

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

func TestHealthRingKeepsTheNewestAndResetsUnknownCursors(t *testing.T) {
	ring := newHealthRing(3, time.UnixMicro(1000))
	if got, next, reset := ring.since(1000); len(got) != 0 || next != 1000 || reset {
		t.Fatalf("empty ring at its own cursor = %v %d %v", got, next, reset)
	}
	for at := range int64(5) {
		ring.add(DrainSummary{AtMS: at})
	}
	seqs := func(s []DrainSummary) (out []uint64) {
		for _, x := range s {
			out = append(out, x.Seq)
		}
		return out
	}
	all, next, reset := ring.since(0)
	if want := []uint64{1003, 1004, 1005}; !reflect.DeepEqual(seqs(all), want) || next != 1005 || !reset || all[0].AtMS != 2 {
		t.Fatalf("since 0 = %v next %d reset %v", seqs(all), next, reset)
	}
	if got, _, reset := ring.since(1003); !reflect.DeepEqual(seqs(got), []uint64{1004, 1005}) || reset {
		t.Errorf("since 1003 = %v reset %v", seqs(got), reset)
	}
	if got, _, reset := ring.since(1005); len(got) != 0 || reset {
		t.Errorf("caught up = %v reset %v", seqs(got), reset)
	}
	for _, cursor := range []uint64{1001, 1006, 99} {
		if got, _, reset := ring.since(cursor); len(got) != 3 || !reset {
			t.Errorf("cursor %d outside the ring = %v reset %v", cursor, seqs(got), reset)
		}
	}
	var none *healthRing
	if got, next, reset := none.since(7); got == nil || len(got) != 0 || next != 0 || !reset {
		t.Errorf("no ring = %v %d %v", got, next, reset)
	}
}

func TestCollectorSummarizesEachDrain(t *testing.T) {
	base := time.UnixMilli(50_000)
	clock := base
	c := New(Config{Requested: true})
	c.now = func() time.Time { return clock }
	c.cfg.Topology = func() (map[string]Rotation, bool) { return map[string]Rotation{"tank": Rotational}, true }
	c.ExcludePools(nil)
	c.readMounts = func() ([]mounttable.Mount, error) {
		return []mounttable.Mount{{FSType: "zfs", Device: "0:19", Source: "tank"}}, nil
	}
	drains := 0
	fake := &fakeKernel{writerState: ebpf.WriterOn, drain: func() ebpf.Snapshot {
		drains++
		clock = clock.Add(1500 * time.Microsecond)
		snap := testSnapshot(clock)
		snap.DevSample = ebpf.Dev{Minor: 19}
		snap.Through[ebpf.StreamTxgWriters] = clock.Add(-time.Millisecond)
		snap.WriterCalibrated = map[string]bool{"tank": true}
		snap.WritersSettled = clock.Add(-200 * time.Millisecond)
		snap.HookCalls = map[ebpf.Hook]uint64{ebpf.HookRead: 40, ebpf.HookSpaSync: 1}
		snap.Activity = []ebpf.Activity{{Dataset: ebpf.Dataset{Name: "tank"}, Events: 3, First: clock.Add(-500 * time.Millisecond), Last: clock.Add(-400 * time.Millisecond)}}
		if drains == 2 {
			snap.Drops = map[ebpf.Drop]uint64{ebpf.DropActivityFull: 4, ebpf.DropPoolNameTooLong: 1}
			snap.Dropped = map[ebpf.Stream]uint64{ebpf.StreamActivity: 4}
			snap.Errors = map[ebpf.Stream]error{ebpf.StreamTxgWriters: errors.New("swap deferred")}
		}
		if drains == 3 {
			snap.Errors = map[ebpf.Stream]error{ebpf.StreamExecs: errors.New("rows lost")}
		}
		clock = clock.Add(time.Second)
		return snap
	}}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	ticks := make(chan time.Time, 2)
	ticks <- base
	ticks <- base
	c.run(context.Background(), ticks)

	health := c.Health(0)
	if health.Backend != "fanotify" || !health.Reset || len(health.Summaries) != 3 || health.NextSeq != health.Summaries[2].Seq {
		t.Fatalf("health after a failing drain = %+v", health)
	}
	first, second, failed := health.Summaries[0], health.Summaries[1], health.Summaries[2]
	if first.DurationUS != 1_001_500 || first.HookCalls["read"] != 40 || first.HookCalls["spa_sync"] != 1 {
		t.Errorf("first summary = %+v", first)
	}
	if got := first.Streams[ebpf.StreamActivity]; got != (StreamHealth{Rows: 1, Capacity: 16384}) {
		t.Errorf("activity stream = %+v", got)
	}
	if first.Writers.State != ebpf.WriterOn || !first.Writers.Calibrated["tank"] || first.Writers.SettledMS == 0 {
		t.Errorf("writers = %+v", first.Writers)
	}
	if first.Feed.Waiting != 1 || first.Feed.NextSeq == 0 {
		t.Errorf("feed before any /io/drain = %+v", first.Feed)
	}
	if want := map[string]uint64{"activity_full": 4, "pool_name_too_long": 1}; !reflect.DeepEqual(second.Drops, want) {
		t.Errorf("drops = %v, want %v", second.Drops, want)
	}
	if second.Streams[ebpf.StreamTxgWriters].Error != "swap deferred" || second.Feed.Waiting != 2 {
		t.Errorf("second summary = %+v", second)
	}
	if failed.Streams[ebpf.StreamExecs].Error != "rows lost" || failed.Feed != second.Feed {
		t.Errorf("the drain that stopped capture = %+v, want the feed as the last drain left it %+v", failed, second.Feed)
	}
	for _, hook := range health.Hooks {
		if hook.State != ebpf.HookOff {
			t.Errorf("hook %s reads %s after capture stopped", hook.Hook, hook.State)
		}
	}

	c.Drain(0)
	if backlog := c.feed.backlog(c.served.Load()); backlog.Waiting != 0 || backlog.NextSeq != c.served.Load() {
		t.Errorf("backlog after core drained = %+v", backlog)
	}
	if again := c.Health(health.NextSeq); len(again.Summaries) != 0 || again.Reset {
		t.Errorf("caught-up health = %+v", again)
	}
}

func TestHealthListsHookStates(t *testing.T) {
	c := New(Config{Requested: true})
	c.publish(ebpf.Report{Verdict: ebpf.VerdictPartial, Hooks: []ebpf.HookResult{
		{Hook: ebpf.HookRead, Symbol: "zpl_iter_read", Required: true},
		{Hook: ebpf.HookMmapWrite},
	}, WriterState: ebpf.WriterOff}, ebpf.CheckPending, "", true)
	hooks := c.Health(0).Hooks
	if len(hooks) != 25 || hooks[0] != (HookHealth{Hook: "read", State: ebpf.HookAttached}) ||
		hooks[10] != (HookHealth{Hook: "mmap_write", State: ebpf.HookMissing}) || hooks[16].State != ebpf.HookOff {
		t.Errorf("hooks = %+v", hooks)
	}
	c.publish(ebpf.Report{Verdict: ebpf.VerdictOK, Hooks: []ebpf.HookResult{{Hook: ebpf.HookRead, Symbol: "zpl_iter_read"}}}, ebpf.CheckPending, "stopped", false)
	if hooks := c.Health(0).Hooks; len(hooks) != 25 || hooks[0].State != ebpf.HookOff {
		t.Errorf("hooks after capture stopped = %+v", hooks)
	}
	if empty := New(Config{}).Health(0); empty.Hooks == nil || empty.Summaries == nil || empty.Backend != "fanotify" {
		t.Errorf("capture off = %+v", empty)
	}
}
