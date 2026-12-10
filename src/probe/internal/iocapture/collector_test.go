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
	setWriters  func(bool)
	writerState ebpf.WriterState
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
	return ebpf.Report{Verdict: ebpf.VerdictOK, WriterState: f.writerState}
}
func (f *fakeKernel) SetTxgWriters(on bool) {
	if f.setWriters != nil {
		f.setWriters(on)
	}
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
			snap.Through[ebpf.StreamTxgWriters] = base.Add(time.Second)
			snap.Errors = map[ebpf.Stream]error{ebpf.StreamTxgWriters: errors.New("optional swap deferred")}
		case 4 * time.Second:
			snap.Errors = map[ebpf.Stream]error{ebpf.StreamTxgSyncs: errors.New("map read failed")}
		}
		return snap
	}}
	c.open = func(cfg ebpf.Config) (kernelCapture, error) {
		if cfg.Bytes || cfg.TxgWriters {
			t.Fatalf("baseline-only probe config = %+v", cfg)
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
	wantGaps := []Gap{
		{FromMS: 10001, ToMS: 11000},
		{FromMS: 10001, ToMS: 12000, Stream: ebpf.StreamTxgWriters},
		{FromMS: 10001, ToMS: 11999, Stream: ebpf.StreamTxgWriters, Reason: "inactive"},
		{FromMS: 11400, ToMS: 11650, Stream: ebpf.StreamDiskReads},
		{FromMS: 12000, ToMS: 14000},
	}
	if !reflect.DeepEqual(feed.Gaps, wantGaps) {
		t.Errorf("gaps = %v, want %v", feed.Gaps, wantGaps)
	}
}

func TestSnapshotLossMapsDropsAndNonfatalErrors(t *testing.T) {
	at := time.UnixMilli(1030)
	snap := testSnapshot(at)
	snap.Dropped = map[ebpf.Stream]uint64{
		ebpf.StreamActivity:   2,
		ebpf.StreamDiskReads:  0,
		ebpf.StreamTxgSyncs:   3,
		ebpf.StreamExecs:      4,
		ebpf.StreamTxgWriters: 5,
	}
	snap.DroppedSince = time.UnixMilli(1010)
	snap.DroppedUntil = time.UnixMilli(1032)
	snap.Through[ebpf.StreamTxgWriters] = time.UnixMilli(1034)
	snap.Errors = map[ebpf.Stream]error{
		ebpf.StreamBytes:      errors.New("stash sweep failed"),
		ebpf.StreamTxgWriters: errors.New("rows lost"),
		ebpf.StreamDiskReads:  nil,
	}
	global := Gap{FromMS: 1008, ToMS: 1016}
	gaps, dropped := snapshotLoss(snap, []Gap{global}, 1005)
	b := newFeed(2, time.UnixMilli(1000))
	b.record(nil, 1005, 1029, 0, gaps, dropped, false)
	got := b.read(0, nil, 0, nil)
	want := []Gap{
		{FromMS: 1005, ToMS: 1032, Stream: ebpf.StreamBytes},
		{FromMS: 1005, ToMS: 1034, Stream: ebpf.StreamTxgWriters},
		global,
		{FromMS: 1010, ToMS: 1032, Stream: ebpf.StreamActivity},
		{FromMS: 1010, ToMS: 1032, Stream: ebpf.StreamExecs},
		{FromMS: 1010, ToMS: 1032, Stream: ebpf.StreamTxgSyncs},
	}
	if got.Dropped != 14 || got.ThroughMS != 1029 || !reflect.DeepEqual(got.Gaps, want) {
		t.Fatalf("feed = %+v, want gaps %v", got, want)
	}
}

func TestCollectorOpenFailureHasNoCoverage(t *testing.T) {
	c := New(Config{Requested: true, Topology: func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational}, true
	}})
	c.open = func(cfg ebpf.Config) (kernelCapture, error) {
		if cfg.TxgWriters || cfg.Bytes {
			t.Fatalf("baseline-only config = %+v", cfg)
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
		!reflect.DeepEqual(feed.Gaps, []Gap{
			{FromMS: 10001, ToMS: 12000},
			{FromMS: 10001, ToMS: 10999, Stream: ebpf.StreamTxgWriters, Reason: "inactive"},
		}) {
		t.Errorf("feed with unclassified pool = %+v", feed)
	}
}

func TestRuntimeWriterCoveragePreservesBaselineAndFinalRows(t *testing.T) {
	base := time.UnixMilli(10_000)
	clock := base
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := New(Config{
		Requested: true,
		Topology:  func() (map[string]Rotation, bool) { return map[string]Rotation{"tank": Rotational}, true },
	})
	c.ExcludePools(nil)
	c.now = func() time.Time { return clock }
	c.readMounts = func() ([]mounttable.Mount, error) { return nil, nil }

	fake := &fakeKernel{writerState: ebpf.WriterOff}
	var toggles []bool
	fake.setWriters = func(on bool) {
		toggles = append(toggles, on)
		switch {
		case len(toggles) == 3:
			fake.writerState = ebpf.WriterFailed
		case on:
			fake.writerState = ebpf.WriterPartial
		default:
			fake.writerState = ebpf.WriterOff
		}
	}
	ticks := make(chan time.Time, 7)
	for i := range cap(ticks) {
		ticks <- base.Add(time.Duration(i) * time.Second)
	}
	iteration := 0
	var states []ebpf.WriterState
	var since []int64
	fake.drain = func() ebpf.Snapshot {
		status := c.Status().Enhanced
		states = append(states, status.State)
		since = append(since, status.SinceMS)
		iteration++
		clock = clock.Add(time.Second)
		snap := testSnapshot(clock)
		event := clock.Add(-500 * time.Millisecond)
		snap.DiskReads = []ebpf.DiskRead{{Pool: "tank", Events: 1, First: event, Last: event}}
		switch iteration {
		case 1, 6:
			c.SetEnhancedTracing(true)
		case 3:
			fake.writerState = ebpf.WriterOn
		case 4:
			c.SetEnhancedTracing(false)
		case 5:
			snap.TxgWriters = []ebpf.TxgWriter{{
				Dataset: ebpf.Dataset{Name: "tank/data"}, Txg: 42, Commits: 1, First: event, Last: event, Verified: true,
			}}
		case 8:
			cancel()
		}
		if fake.writerState == ebpf.WriterOn {
			snap.WriterCalibrated = map[string]bool{"tank": true}
		}
		return snap
	}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	c.run(ctx, ticks)

	wantStates := []ebpf.WriterState{
		ebpf.WriterOff, ebpf.WriterOff, ebpf.WriterPartial, ebpf.WriterOn,
		ebpf.WriterOn, ebpf.WriterOff, ebpf.WriterOff, ebpf.WriterFailed,
	}
	if !slices.Equal(states, wantStates) || !slices.Equal(toggles, []bool{true, false, true}) {
		t.Fatalf("states=%v toggles=%v", states, toggles)
	}
	if since[2] != 12_000 || since[3] != 13_000 || since[4] != since[3] || since[5] != 15_000 || since[7] != 17_000 {
		t.Fatalf("effective transition times = %v", since[2:])
	}
	feed := c.Drain(0)
	if len(feed.Rows) != 9 {
		t.Fatalf("want eight baseline rows and one final writer row: %+v", feed.Rows)
	}
	if writer := feed.Rows[5]; writer.Kind != "txg_writer" || writer.Verified == nil || !*writer.Verified {
		t.Fatalf("final writer evidence = %+v", writer)
	}
	wantGaps := []Gap{
		{FromMS: 10_001, ToMS: 10_999, Stream: ebpf.StreamTxgWriters, Reason: "inactive"},
		{FromMS: 11_000, ToMS: 11_999, Stream: ebpf.StreamTxgWriters, Pool: "tank", Reason: "inactive"},
		{FromMS: 13_000, ToMS: 16_999, Stream: ebpf.StreamTxgWriters, Reason: "inactive"},
		{FromMS: 17_000, ToMS: 18_000},
	}
	if !slices.Equal(feed.Gaps, wantGaps) {
		t.Fatalf("gaps = %v, want %v", feed.Gaps, wantGaps)
	}
}

func TestIdleUncalibratedPoolKeepsWriterHistoryOnCalibratedPools(t *testing.T) {
	base := time.UnixMilli(10_000)
	clock := base
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := New(Config{Requested: true, Topology: func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational, "pool2": Rotational}, true
	}})
	c.ExcludePools(nil)
	c.now = func() time.Time { return clock }
	c.readMounts = func() ([]mounttable.Mount, error) { return nil, nil }

	fake := &fakeKernel{writerState: ebpf.WriterOff}
	fake.setWriters = func(on bool) { fake.writerState = ebpf.WriterPartial }
	ticks := make(chan time.Time, 6)
	for i := range cap(ticks) {
		ticks <- base.Add(time.Duration(i) * time.Second)
	}
	iteration := 0
	var states []ebpf.WriterState
	fake.drain = func() ebpf.Snapshot {
		states = append(states, c.Status().Enhanced.State)
		switch iteration++; iteration {
		case 1:
			c.SetEnhancedTracing(true)
		case 6:
			cancel()
		}
		clock = clock.Add(time.Second)
		snap := testSnapshot(clock)
		snap.WriterCalibrated = map[string]bool{"tank": true}
		return snap
	}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	c.run(ctx, ticks)

	if states[len(states)-1] != ebpf.WriterPartial {
		t.Errorf("collector-wide states = %v, want partial while pool2 is uncalibrated", states)
	}
	feed := c.Drain(0)
	var writerGaps []Gap
	for _, gap := range feed.Gaps {
		if gap.Stream == ebpf.StreamTxgWriters {
			writerGaps = append(writerGaps, gap)
		}
	}
	want := []Gap{
		{FromMS: 10_001, ToMS: 10_999, Stream: ebpf.StreamTxgWriters, Reason: "inactive"},
		{FromMS: 11_000, ToMS: 14_999, Stream: ebpf.StreamTxgWriters, Pool: "pool2", Reason: "inactive"},
	}
	if !slices.Equal(writerGaps, want) {
		t.Fatalf("writer gaps = %v, want %v", writerGaps, want)
	}
}

func TestFeedPublishesWriterWatermarkOnlyWhileWritersRun(t *testing.T) {
	base := time.UnixMilli(10_000)
	clock := base
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := New(Config{Requested: true, Topology: func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational}, true
	}})
	c.ExcludePools(nil)
	c.now = func() time.Time { return clock }
	c.readMounts = func() ([]mounttable.Mount, error) { return nil, nil }
	c.SetEnhancedTracing(true)

	fake := &fakeKernel{writerState: ebpf.WriterOff}
	fake.setWriters = func(on bool) {
		fake.writerState = map[bool]ebpf.WriterState{true: ebpf.WriterOn, false: ebpf.WriterOff}[on]
	}
	ticks := make(chan time.Time, 4)
	for i := range cap(ticks) {
		ticks <- base.Add(time.Duration(i) * time.Second)
	}
	var published []int64
	fake.drain = func() ebpf.Snapshot {
		published = append(published, c.Drain(0).WritersSettledMS)
		if len(published) == 2 {
			c.SetEnhancedTracing(false)
		} else if len(published) == 4 {
			cancel()
		}
		clock = clock.Add(time.Second)
		snap := testSnapshot(clock)
		if fake.writerState == ebpf.WriterOn {
			snap.WritersSettled = clock.Add(-300*time.Millisecond + 400*time.Microsecond)
		}
		return snap
	}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	c.run(ctx, ticks)

	if want := []int64{0, 10_699, 11_699, 0}; !slices.Equal(published, want) {
		t.Fatalf("published watermarks = %v, want %v", published, want)
	}
}
