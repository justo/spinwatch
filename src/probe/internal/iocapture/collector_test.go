package iocapture

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

type fakeKernel struct {
	poolSets    [][]string
	datasetSets [][]ebpf.Dataset
	drain       func() ebpf.Snapshot
	closed      bool
}

func (f *fakeKernel) SetWatchedPools(pools []string) error {
	f.poolSets = append(f.poolSets, slices.Clone(pools))
	return nil
}

func (f *fakeKernel) SetWatchedDatasets(datasets []ebpf.Dataset) error {
	f.datasetSets = append(f.datasetSets, slices.Clone(datasets))
	return nil
}

func (f *fakeKernel) Drain() ebpf.Snapshot { return f.drain() }
func (f *fakeKernel) Report() ebpf.Report {
	return ebpf.Report{Verdict: ebpf.VerdictOK}
}
func (f *fakeKernel) Close() error { f.closed = true; return nil }

func testSnapshot(at time.Time) ebpf.Snapshot {
	s := ebpf.Snapshot{At: at, Through: make(map[ebpf.Stream]time.Time)}
	for _, stream := range mandatoryStreams {
		s.Through[stream] = at.Add(-time.Millisecond)
	}
	return s
}

func TestCollectorScopesFiltersAndFallsBackOnDrainError(t *testing.T) {
	base := time.UnixMilli(10000)
	clock := base
	hdd := map[string]Rotation{"tank": Rotational, "pool2": Rotational, "ssd": SolidState}
	var active []bool
	c := New(Config{Requested: true, OnActive: func(on bool) { active = append(active, on) }})
	c.now = func() time.Time { return clock }
	c.cfg.Topology = func() (map[string]Rotation, bool) {
		if clock.After(base) {
			c.ExcludePools(map[string]bool{"pool2": true})
		}
		return hdd, true
	}
	c.readMounts = func() ([]mounttable.Mount, error) {
		mounts := []mounttable.Mount{
			{FSType: "zfs", Device: "0:19", Source: "tank/media"},
			{FSType: "zfs", Device: "0:19", Source: "tank/media"},
			{FSType: "zfs", Device: "0:22", Source: "tank/media@copy"},
			{FSType: "zfs", Device: "0:23", Source: "pool2"},
			{FSType: "zfs", Device: "0:25", Source: "ssd"},
			{FSType: "tmpfs", Device: "0:26", Source: "tmpfs"},
		}
		return mounts, nil
	}
	fake := &fakeKernel{drain: func() ebpf.Snapshot {
		clock = clock.Add(time.Second)
		snap := testSnapshot(clock)
		switch clock.Sub(base) {
		case time.Second:
			snap.DevSample = ebpf.Dev{Minor: 25}
			snap.HookCalls = map[ebpf.Hook]uint64{ebpf.HookRead: 1}
		case 2 * time.Second:
			snap.DiskReads = []ebpf.DiskRead{{Pool: "tank", Events: 1, First: clock.Add(-900 * time.Millisecond), Last: clock.Add(-900 * time.Millisecond)}}
			snap.Dropped = map[ebpf.Stream]uint64{ebpf.StreamDiskReads: 2}
			snap.DroppedSince = clock.Add(-600 * time.Millisecond)
			snap.DroppedUntil = clock.Add(-350 * time.Millisecond)
		case 4 * time.Second:
			snap.Errors = map[ebpf.Stream]error{ebpf.StreamTxgSyncs: errors.New("map read failed")}
		}
		return snap
	}}
	c.open = func(cfg ebpf.Config) (kernelCapture, error) {
		if cfg.Bytes || cfg.TxgWriters {
			t.Fatalf("default return probe config = %+v", cfg)
		}
		return fake, nil
	}
	ticks := make(chan time.Time, 3)
	for i := range cap(ticks) {
		ticks <- base.Add(time.Duration(i) * time.Second)
	}
	c.run(context.Background(), ticks)

	if !fake.closed || !reflect.DeepEqual(active, []bool{true, false}) {
		t.Fatalf("closed = %v, activation changes = %v", fake.closed, active)
	}
	if want := [][]string{{"pool2", "tank"}, {"tank"}}; !reflect.DeepEqual(fake.poolSets, want) {
		t.Errorf("installed pools = %v, want %v", fake.poolSets, want)
	}
	dataset := ebpf.Dataset{Dev: ebpf.Dev{Minor: 19}, Name: "tank/media"}
	if want := [][]ebpf.Dataset{{{Dev: ebpf.Dev{Minor: 23}, Name: "pool2"}, dataset}, {dataset}}; !reflect.DeepEqual(fake.datasetSets, want) {
		t.Errorf("installed datasets = %v, want %v", fake.datasetSets, want)
	}
	status := c.Status()
	if status.Backend != "fanotify" || status.Available || status.DevCheck != ebpf.CheckConfirmed || !strings.Contains(status.Reason, "map read failed") {
		t.Fatalf("status after drain failed = %+v", status)
	}
	feed := c.Drain(0)
	if feed.FromMS != 10001 || feed.ThroughMS != 11999 || feed.Dropped != 2 || len(feed.Rows) != 1 {
		t.Fatalf("retained feed after failure = %+v", feed)
	}
	wantGaps := []Gap{{10001, 11000}, {11400, 11650}, {12000, 14000}}
	if !reflect.DeepEqual(feed.Gaps, wantGaps) {
		t.Errorf("gaps = %v, want %v", feed.Gaps, wantGaps)
	}
}

func TestCollectorOpenFailureHasNoCoverage(t *testing.T) {
	c := New(Config{Requested: true, TxgWriters: true, Topology: func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational}, true
	}})
	c.open = func(cfg ebpf.Config) (kernelCapture, error) {
		if !cfg.TxgWriters || cfg.Bytes {
			t.Fatalf("writer-only config = %+v", cfg)
		}
		return nil, &ebpf.OpenError{Report: ebpf.Report{Verdict: ebpf.VerdictFailed, Reason: "attach failed"}}
	}
	c.ExcludePools(nil)
	c.Run(context.Background())
	status := c.Status()
	if status.Backend != "fanotify" || status.Available || status.Reason != "attach failed" || status.Verdict != ebpf.VerdictFailed {
		t.Fatalf("failed attach status = %+v", status)
	}
	if feed := c.Query(0, 20000); feed.FromMS != 0 || feed.ThroughMS != 0 || len(feed.Rows) != 0 {
		t.Fatalf("failed attach feed = %+v", feed)
	}
}

func TestCommonThroughUsesSlowestStreamAndConservativeMillisecond(t *testing.T) {
	at := time.UnixMilli(10000)
	snap := testSnapshot(at)
	snap.Through[ebpf.StreamTxgSyncs] = at.Add(-100 * time.Microsecond)
	snap.Through[ebpf.StreamDiskReads] = at.Add(-2100 * time.Microsecond)
	if got := commonThrough(snap, at); got != 9996 {
		t.Fatalf("watermark = %d, want 9996", got)
	}
}

func TestMountedPoolWithoutDiscoveryMakesCoverageUncertain(t *testing.T) {
	mounts := []mounttable.Mount{{FSType: "zfs", Device: "0:39", Source: "newpool/photos"}}
	if _, _, uncertain, err := watchedMounts(mounts, nil, nil); err != nil || !uncertain {
		t.Fatalf("undiscovered mount: uncertain = %v, error = %v", uncertain, err)
	}
	if _, _, uncertain, err := watchedMounts(mounts, map[string]Rotation{"newpool": SolidState}, nil); err != nil || uncertain {
		t.Fatalf("known SSD mount: uncertain = %v, error = %v", uncertain, err)
	}
}

func TestCollectorMarksUnknownRotationAsGapAndClosesOnShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	base := time.UnixMilli(10000)
	clock := base
	c := New(Config{
		Requested: true,
		Topology: func() (map[string]Rotation, bool) {
			return map[string]Rotation{"tank": Rotational, "pool2": UnknownRotation}, true
		},
	})
	c.now = func() time.Time { return clock }
	c.readMounts = func() ([]mounttable.Mount, error) { return nil, nil }

	kernel := &fakeKernel{drain: func() ebpf.Snapshot {
		clock = clock.Add(time.Second)
		if clock.Sub(base) == 2*time.Second {
			cancel()
		}
		return testSnapshot(clock)
	}}
	c.open = func(ebpf.Config) (kernelCapture, error) { return kernel, nil }
	ticks := make(chan time.Time, 1)
	ticks <- base.Add(time.Second)
	c.run(ctx, ticks)

	if !kernel.closed || c.Status().Backend != "fanotify" {
		t.Fatalf("shutdown did not close capture: closed=%v status=%+v", kernel.closed, c.Status())
	}
	if !reflect.DeepEqual(kernel.poolSets, [][]string{{"tank"}}) {
		t.Errorf("installed pools = %v, want only confirmed HDD pools", kernel.poolSets)
	}
	feed := c.Query(0, 20000)
	if feed.FromMS != 10001 || feed.ThroughMS != 10999 ||
		!reflect.DeepEqual(feed.Gaps, []Gap{{10001, 12000}}) {
		t.Errorf("feed with unclassified pool = %+v", feed)
	}
}
