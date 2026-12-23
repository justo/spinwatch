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
	var states []string
	c := New(Config{})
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
		states = append(states, c.Status().State)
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

	if want := []string{StateStarting, StateActive, StateActive, StateActive}; !fake.closed || !reflect.DeepEqual(states, want) {
		t.Fatalf("closed = %v, states seen while draining = %v, want %v", fake.closed, states, want)
	}
	if want := [][]string{{"pool2", "tank"}, {"tank"}}; !reflect.DeepEqual(fake.poolSets, want) {
		t.Errorf("installed pools = %v, want %v", fake.poolSets, want)
	}
	dataset := ebpf.Dataset{Dev: ebpf.Dev{Minor: 19}, Name: "tank/media"}
	if want := [][]ebpf.Dataset{{{Dev: ebpf.Dev{Minor: 23}, Name: "pool2"}, dataset}, {dataset}}; !reflect.DeepEqual(fake.datasetSets, want) {
		t.Errorf("installed datasets = %v, want %v", fake.datasetSets, want)
	}
	status := c.Status()
	if status.State != StateUnavailable || status.SinceMS != clock.UnixMilli() || status.DevCheck != ebpf.CheckConfirmed || !strings.Contains(status.Reason, "map read failed") {
		t.Fatalf("status after drain failed = %+v", status)
	}
	feed := c.Drain(0)
	if feed.FromMS != 10001 || feed.ThroughMS != 11999 || feed.Dropped != 2 || len(feed.Rows) != 1 {
		t.Fatalf("retained feed after failure = %+v", feed)
	}
	wantGaps := []Gap{
		{FromMS: 10001, ToMS: 12000, Stream: ebpf.StreamTxgWriters},
		{FromMS: 10001, ToMS: 11999, Stream: ebpf.StreamTxgWriters, Reason: "inactive"},
		{FromMS: 11400, ToMS: 11650, Stream: ebpf.StreamDiskReads},
		{FromMS: 12000, ToMS: 14000},
	}
	if !reflect.DeepEqual(feed.Gaps, wantGaps) {
		t.Errorf("gaps = %v, want %v", feed.Gaps, wantGaps)
	}
}

func TestCollectorPoolResumeLeavesAnInactiveGapOnlyForThatPool(t *testing.T) {
	clock := time.UnixMilli(10000)
	tick := 0
	c := New(Config{})
	c.now = func() time.Time { return clock }
	c.cfg.Topology = func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational, "pool2": Rotational}, true
	}
	c.readMounts = func() ([]mounttable.Mount, error) {
		if tick == 3 {
			clock = clock.Add(400 * time.Millisecond)
		}
		return nil, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ticks := make(chan time.Time, 4)
	for range cap(ticks) {
		ticks <- clock
	}
	var resumed Feed
	fake := &fakeKernel{drain: func() ebpf.Snapshot {
		tick++
		clock = clock.Add(time.Second)
		switch tick {
		case 1:
			c.ExcludePools(map[string]bool{"pool2": true})
		case 3:
			c.ExcludePools(nil)
		case 5:
			resumed = c.Drain(0)
			cancel()
		}
		return testSnapshot(clock)
	}}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	c.run(ctx, ticks)
	var scope []Gap
	for _, gap := range resumed.Gaps {
		if gap.Stream == "" {
			scope = append(scope, gap)
		}
	}
	want := []Gap{{FromMS: 10001, ToMS: 13400, Pool: "pool2", Reason: "inactive"}}
	if !reflect.DeepEqual(scope, want) {
		t.Fatalf("baseline gaps at re-enable = %v, want %v", scope, want)
	}
}

func TestMountChangesLoseOnlyWhatTheNewFilterMissed(t *testing.T) {
	zfs := func(device, source string) mounttable.Mount {
		return mounttable.Mount{FSType: "zfs", Device: device, Source: source}
	}
	both := map[string]Rotation{"tank": Rotational, "backup": Rotational, "ssd": SolidState}
	tankOnly := map[string]Rotation{"tank": Rotational, "ssd": SolidState}
	media, photos := zfs("0:40", "tank/media"), zfs("0:50", "backup/photos")
	datasetGaps := func(from, to int64, pool string) []Gap {
		return []Gap{
			{FromMS: from, ToMS: to, Stream: ebpf.StreamActivity, Pool: pool},
			{FromMS: from, ToMS: to, Stream: ebpf.StreamTxgWriters, Pool: pool},
		}
	}
	for _, tt := range []struct {
		name   string
		mounts [][]mounttable.Mount // one mount table per drain, a second apart; filters install 10 ms later
		pools  []map[string]Rotation
		want   []Gap
	}{
		{
			name: "replication mounts received datasets one after another",
			mounts: [][]mounttable.Mount{
				{media, photos},
				{media, photos, zfs("0:51", "backup/a")},
				{media, photos, zfs("0:51", "backup/a"), zfs("0:52", "backup/b")},
				{media, photos, zfs("0:51", "backup/a"), zfs("0:52", "backup/b")},
				{media, photos, zfs("0:51", "backup/a"), zfs("0:52", "backup/b")},
			},
			want: datasetGaps(10011, 12010, "backup"),
		},
		{
			name:   "unmount",
			mounts: [][]mounttable.Mount{{media, photos}, {media}, {media}},
		},
		{
			name:   "remount on the same device seen unmounted in between",
			mounts: [][]mounttable.Mount{{media, photos}, {media}, {media, photos}},
			want:   datasetGaps(11000, 12010, "backup"),
		},
		{
			name:   "remount on a new device",
			mounts: [][]mounttable.Mount{{media, photos}, {media, zfs("0:53", "backup/photos")}},
			want:   datasetGaps(10011, 11010, "backup"),
		},
		{
			name:   "device reused by a snapshot of an unwatched pool",
			mounts: [][]mounttable.Mount{{media, photos}, {media, zfs("0:50", "ssd/apps@auto")}},
			want:   datasetGaps(10011, 11010, "backup"),
		},
		{
			name:   "device reused by another watched pool",
			mounts: [][]mounttable.Mount{{media, photos}, {media, zfs("0:50", "tank/new")}},
			want: []Gap{
				{FromMS: 10011, ToMS: 11010, Stream: ebpf.StreamActivity, Pool: "backup"},
				{FromMS: 10011, ToMS: 11010, Stream: ebpf.StreamActivity, Pool: "tank"},
				{FromMS: 10011, ToMS: 11010, Stream: ebpf.StreamTxgWriters, Pool: "backup"},
				{FromMS: 10011, ToMS: 11010, Stream: ebpf.StreamTxgWriters, Pool: "tank"},
			},
		},
		{
			name:   "unwatched pool mount",
			mounts: [][]mounttable.Mount{{media, photos}, {media, photos, zfs("0:60", "ssd/apps")}},
		},
		{
			name:   "pool added",
			mounts: [][]mounttable.Mount{{media}, {media, photos}},
			pools:  []map[string]Rotation{tankOnly, both},
			want:   []Gap{{FromMS: 10011, ToMS: 11010, Pool: "backup"}},
		},
		{
			name:   "pool removed",
			mounts: [][]mounttable.Mount{{media, photos}, {media}},
			pools:  []map[string]Rotation{both, tankOnly},
			want:   []Gap{{FromMS: 10011, ToMS: 11010, Pool: "backup"}},
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			clock, tick := time.UnixMilli(10000), 0
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			c := New(Config{Topology: func() (map[string]Rotation, bool) {
				if tt.pools != nil {
					return tt.pools[min(tick, len(tt.pools)-1)], true
				}
				return both, true
			}})
			c.ExcludePools(nil)
			c.now = func() time.Time { return clock }
			c.readMounts = func() ([]mounttable.Mount, error) {
				clock = clock.Add(10 * time.Millisecond)
				return tt.mounts[min(tick, len(tt.mounts)-1)], nil
			}
			var feed Feed
			fake := &fakeKernel{drain: func() ebpf.Snapshot {
				if tick++; tick > len(tt.mounts) {
					feed = c.Drain(0) // before shutdown adds its own gap
					cancel()
				}
				clock = time.UnixMilli(10000 + int64(tick)*1000)
				return testSnapshot(clock)
			}}
			c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
			ticks := make(chan time.Time, len(tt.mounts))
			for range cap(ticks) {
				ticks <- clock
			}
			c.run(ctx, ticks)
			got := slices.DeleteFunc(feed.Gaps, func(gap Gap) bool { return gap.Reason == "inactive" })
			if len(got) == 0 && len(tt.want) == 0 {
				return
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("gaps = %+v\nwant %+v", got, tt.want)
			}
		})
	}
}

func TestPublishRestartsActiveTimestampsWhenTheFeedClockResets(t *testing.T) {
	for _, shift := range []time.Duration{-2 * time.Minute, 2 * time.Minute} {
		base := time.UnixMilli(250000)
		c := New(Config{})
		c.now = func() time.Time { return base }
		report := ebpf.Report{Verdict: ebpf.VerdictOK, WriterState: ebpf.WriterOn}
		c.publish(report, ebpf.CheckConfirmed, "", base)
		prior := c.Status()
		base = base.Add(shift)
		c.feed.record(nil, base.UnixMilli(), base.UnixMilli(), base.Add(-feedAge).UnixMilli(), nil, 0, true)
		c.publish(report, ebpf.CheckConfirmed, "", base)
		got := c.Status()
		if got.State != StateActive || got.SinceMS != base.UnixMilli() || got.Enhanced.SinceMS != base.UnixMilli() {
			t.Errorf("active status after %s clock adjustment = %+v", shift, got)
		}
		if got.Generation == prior.Generation || got.Generation != c.Drain(0).Generation {
			t.Errorf("active status does not identify the reset feed: old %q, current %q", prior.Generation, got.Generation)
		}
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
	c := New(Config{Topology: func() (map[string]Rotation, bool) {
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
	if status.State != StateUnavailable || status.Reason != "attach failed" || status.Verdict != ebpf.VerdictFailed {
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
	if _, _, unknown, err := watchedMounts(mounts, nil, nil); err != nil || !unknown["newpool"] {
		t.Fatalf("undiscovered mount: unknown = %v, error = %v", unknown, err)
	}
	if _, _, unknown, err := watchedMounts(mounts, map[string]Rotation{"newpool": SolidState}, nil); err != nil || len(unknown) != 0 {
		t.Fatalf("known SSD mount: unknown = %v, error = %v", unknown, err)
	}
}

// A second pool on a split boot SSD is mounted but never reported by disk.query.
func TestUnreportedPoolLeavesOtherPoolsCovered(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	base := time.UnixMilli(10_000)
	clock := base
	c := New(Config{
		Topology: func() (map[string]Rotation, bool) { return map[string]Rotation{"tank": Rotational}, true },
	})
	c.now = func() time.Time { return clock }
	c.readMounts = func() ([]mounttable.Mount, error) {
		return []mounttable.Mount{{FSType: "zfs", Device: "0:39", Source: "pool2/apps"}}, nil
	}
	ticks := make(chan time.Time, 1)
	var during Feed
	kernel := &fakeKernel{drain: func() ebpf.Snapshot {
		clock = clock.Add(time.Second)
		if clock.Sub(base) == 4*time.Second {
			during = c.Query(0, 20_000)
			cancel()
		} else {
			ticks <- clock
		}
		return testSnapshot(clock)
	}}
	c.open = func(ebpf.Config) (kernelCapture, error) { return kernel, nil }
	c.run(ctx, ticks)

	scoped := false
	for _, gap := range during.Gaps {
		if gap.Pool == "" && gap.Stream == "" {
			t.Errorf("gap covers every pool: %+v", gap)
		}
		scoped = scoped || gap.Pool == "pool2"
	}
	if !scoped {
		t.Errorf("gaps = %+v, want one for pool2", during.Gaps)
	}
}

func TestCollectorMarksUnknownRotationAsGapAndClosesOnShutdown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	base := time.UnixMilli(10000)
	clock := base
	c := New(Config{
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

	if !kernel.closed || c.Status().State != StateUnavailable {
		t.Fatalf("shutdown did not close capture: closed=%v status=%+v", kernel.closed, c.Status())
	}
	if !reflect.DeepEqual(kernel.poolSets, [][]string{{"tank"}}) {
		t.Errorf("installed pools = %v, want only confirmed HDD pools", kernel.poolSets)
	}
	feed := c.Query(0, 20000)
	if feed.FromMS != 10001 || feed.ThroughMS != 10999 ||
		!reflect.DeepEqual(feed.Gaps, []Gap{
			{FromMS: 10001, ToMS: 11000, Pool: "pool2"},
			{FromMS: 10001, ToMS: 10999, Stream: ebpf.StreamTxgWriters, Reason: "inactive"},
			{FromMS: 11000, ToMS: 12000}, // shutdown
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
		Topology: func() (map[string]Rotation, bool) { return map[string]Rotation{"tank": Rotational}, true },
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
			fake.writerState = ebpf.WriterOn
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
		case 4:
			c.SetEnhancedTracing(false)
		case 5:
			snap.TxgWriters = []ebpf.TxgWriter{{
				Dataset: ebpf.Dataset{Name: "tank/data"}, Txg: 42, Commits: 1, First: event, Last: event, Verified: true,
			}}
		case 8:
			cancel()
		}
		return snap
	}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	c.run(ctx, ticks)

	wantStates := []ebpf.WriterState{
		ebpf.WriterOff, ebpf.WriterOff, ebpf.WriterOn, ebpf.WriterOn,
		ebpf.WriterOn, ebpf.WriterOff, ebpf.WriterOff, ebpf.WriterFailed,
	}
	if !slices.Equal(states, wantStates) || !slices.Equal(toggles, []bool{true, false, true}) {
		t.Fatalf("states=%v toggles=%v", states, toggles)
	}
	if since[2] != 12_000 || since[3] != since[2] || since[4] != since[2] || since[5] != 15_000 || since[7] != 17_000 {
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
		{FromMS: 13_000, ToMS: 16_999, Stream: ebpf.StreamTxgWriters, Reason: "inactive"},
		{FromMS: 17_000, ToMS: 18_000},
	}
	if !slices.Equal(feed.Gaps, wantGaps) {
		t.Fatalf("gaps = %v, want %v", feed.Gaps, wantGaps)
	}
}

func TestFeedPublishesWriterWatermarkOnlyWhileWritersRun(t *testing.T) {
	base := time.UnixMilli(10_000)
	clock := base
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := New(Config{Topology: func() (map[string]Rotation, bool) {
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

func TestAFailedOffIsRetriedButAFailedOnIsNot(t *testing.T) {
	base := time.UnixMilli(10_000)
	clock := base
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := New(Config{Topology: func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational}, true
	}})
	c.ExcludePools(nil)
	c.now = func() time.Time { return clock }
	c.readMounts = func() ([]mounttable.Mount, error) { return nil, nil }
	c.SetEnhancedTracing(true)

	results := []ebpf.WriterState{ebpf.WriterFailed, ebpf.WriterFailed, ebpf.WriterFailed, ebpf.WriterOff}
	fake := &fakeKernel{writerState: ebpf.WriterOff}
	var toggles []bool
	fake.setWriters = func(on bool) {
		fake.writerState = results[min(len(toggles), len(results)-1)]
		toggles = append(toggles, on)
	}
	ticks := make(chan time.Time, 8)
	for i := range cap(ticks) {
		ticks <- base.Add(time.Duration(i) * time.Second)
	}
	drains := 0
	fake.drain = func() ebpf.Snapshot {
		switch drains++; drains {
		case 3:
			if len(toggles) != 1 {
				t.Errorf("failed On was repeated: %v", toggles)
			}
			c.SetEnhancedTracing(false)
		case 8:
			cancel()
		}
		clock = clock.Add(time.Second)
		return testSnapshot(clock)
	}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	c.run(ctx, ticks)

	if want := []bool{true, false, false, false}; !slices.Equal(toggles, want) {
		t.Errorf("toggles = %v, want %v", toggles, want)
	}
}

func TestClockStepKeepsRowsDrainedAfterTheNewStart(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	clock, tick := time.UnixMilli(500_000), 0
	c := New(Config{Topology: func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational}, true
	}})
	c.ExcludePools(nil)
	c.now = func() time.Time { return clock }
	c.readMounts = func() ([]mounttable.Mount, error) {
		mounts := []mounttable.Mount{{FSType: "zfs", Device: "0:40", Source: "tank/media"}}
		if tick == 2 {
			clock = clock.Add(10 * time.Millisecond)
		}
		if tick >= 2 {
			mounts = append(mounts, mounttable.Mount{FSType: "zfs", Device: "0:41", Source: "tank/new"})
		}
		return mounts, nil
	}
	stepped := time.UnixMilli(200_000)
	read := func(at time.Time) ebpf.DiskRead {
		return ebpf.DiskRead{Pool: "tank", Events: 1, First: at, Last: at}
	}
	var feed Feed
	fake := &fakeKernel{drain: func() ebpf.Snapshot {
		tick++
		switch tick {
		case 1:
			clock = clock.Add(time.Second)
		case 2:
			clock = stepped
		case 3:
			clock = stepped.Add(time.Second)
		case 4:
			clock = stepped.Add(2 * time.Second)
		case 5:
			feed = c.Drain(0)
			cancel()
		}
		snap := testSnapshot(clock)
		if tick == 2 {
			// Each stream swaps after the anchor, so this drain already removed the later read from the kernel.
			snap.DiskReads = []ebpf.DiskRead{read(stepped.Add(-time.Second)), read(stepped.Add(5 * time.Millisecond))}
		}
		return snap
	}}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	ticks := make(chan time.Time, 4)
	for range cap(ticks) {
		ticks <- clock
	}
	c.run(ctx, ticks)

	if feed.FromMS != 200_001 || len(feed.Rows) != 1 || feed.Rows[0].FirstMS != 200_005 {
		t.Errorf("coverage from %d with rows %+v, want the read at 200005 kept", feed.FromMS, feed.Rows)
	}
	want := []Gap{
		{FromMS: 200_001, ToMS: 200_010, Stream: ebpf.StreamActivity, Pool: "tank"},
		{FromMS: 200_001, ToMS: 200_010, Stream: ebpf.StreamTxgWriters, Pool: "tank"},
	}
	got := slices.DeleteFunc(feed.Gaps, func(gap Gap) bool { return gap.Reason == "inactive" })
	if !slices.Equal(got, want) {
		t.Errorf("gaps after the step = %+v, want %+v", got, want)
	}
}

func TestPoolExcludedDuringADrainLosesNoRowsUnreported(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	clock, tick := time.UnixMilli(10_000), 0
	c := New(Config{Topology: func() (map[string]Rotation, bool) {
		return map[string]Rotation{"tank": Rotational}, true
	}})
	c.ExcludePools(nil)
	c.now = func() time.Time { return clock }
	c.readMounts = func() ([]mounttable.Mount, error) { return nil, nil }
	event := time.UnixMilli(10_500)
	var feed Feed
	fake := &fakeKernel{drain: func() ebpf.Snapshot {
		tick++
		clock = clock.Add(time.Second)
		snap := testSnapshot(clock)
		switch tick {
		case 2:
			c.ExcludePools(map[string]bool{"tank": true})
			snap.DiskReads = []ebpf.DiskRead{{Pool: "tank", Events: 1, First: event, Last: event}}
		case 3:
			c.ExcludePools(nil)
		case 5:
			feed = c.Query(event.UnixMilli(), event.UnixMilli())
			cancel()
		}
		return snap
	}}
	c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
	ticks := make(chan time.Time, 4)
	for range cap(ticks) {
		ticks <- clock
	}
	c.run(ctx, ticks)

	covered := !slices.ContainsFunc(feed.Gaps, func(gap Gap) bool {
		return gap.Stream == "" && gap.FromMS <= event.UnixMilli() && gap.ToMS >= event.UnixMilli()
	})
	if covered && len(feed.Rows) != 1 {
		t.Errorf("rows = %+v, gaps = %+v: a read vanished from an interval reported as covered", feed.Rows, feed.Gaps)
	}
}

func TestCaptureNeverOpensBeforeCoreSendsItsExclusions(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	polled := make(chan struct{})
	c := New(Config{Topology: func() (map[string]Rotation, bool) {
		select {
		case polled <- struct{}{}:
		case <-ctx.Done():
		}
		return map[string]Rotation{"tank": Rotational}, true
	}})
	c.interval = time.Millisecond
	opened := make(chan struct{})
	c.open = func(ebpf.Config) (kernelCapture, error) {
		close(opened)
		return nil, errors.New("not in this test")
	}
	done := make(chan struct{})
	go func() { defer close(done); c.Run(ctx) }()
	for range 3 {
		select {
		case <-polled:
		case <-opened:
			t.Fatal("capture opened while excluded pools were still unknown")
		case <-ctx.Done():
			t.Fatal("capture stopped checking topology")
		}
	}
	c.ExcludePools(nil)
	for {
		select {
		case <-polled:
		case <-done:
			select {
			case <-opened:
				return
			default:
				t.Fatal("capture exited without opening")
			}
		case <-ctx.Done():
			t.Fatal("capture failed to start after exclusions arrived")
		}
	}
}

type failingFilters struct{ *fakeKernel }

func (f failingFilters) SetWatchedDatasets(datasets []ebpf.Dataset) error {
	if len(datasets) > 1 {
		return errors.New("map full")
	}
	return nil
}

func TestUnusableTopologyStopsCaptureAndMarksTheRest(t *testing.T) {
	media := mounttable.Mount{FSType: "zfs", Device: "0:40", Source: "tank/media"}
	for name, tt := range map[string]struct {
		mounts []mounttable.Mount
		err    error
		reason string
	}{
		"mountinfo unreadable": {err: errors.New("denied"), reason: "read host mountinfo: denied"},
		"mount device invalid": {mounts: []mounttable.Mount{{FSType: "zfs", Device: "x", Source: "tank"}}, reason: "host ZFS mount device"},
		"filter refused":       {mounts: []mounttable.Mount{media, {FSType: "zfs", Device: "0:41", Source: "tank/new"}}, reason: "eBPF dataset filters: map full"},
	} {
		t.Run(name, func(t *testing.T) {
			clock, drains := time.UnixMilli(10_000), 0
			c := New(Config{Topology: func() (map[string]Rotation, bool) { return map[string]Rotation{"tank": Rotational}, true }})
			c.ExcludePools(nil)
			c.now = func() time.Time { return clock }
			c.readMounts = func() ([]mounttable.Mount, error) {
				if drains < 2 {
					return []mounttable.Mount{media}, nil
				}
				return tt.mounts, tt.err
			}
			fake := failingFilters{&fakeKernel{drain: func() ebpf.Snapshot {
				drains++
				clock = clock.Add(time.Second)
				return testSnapshot(clock)
			}}}
			c.open = func(ebpf.Config) (kernelCapture, error) { return fake, nil }
			ticks := make(chan time.Time, 2)
			ticks <- clock
			ticks <- clock
			c.run(context.Background(), ticks)

			status, feed := c.Status(), c.Drain(0)
			if !fake.closed || drains != 2 || status.State != StateUnavailable || !strings.Contains(status.Reason, tt.reason) {
				t.Errorf("closed = %v after %d drains, status = %+v", fake.closed, drains, status)
			}
			if tail := (Gap{FromMS: 11_000, ToMS: 12_000}); feed.ThroughMS != 10_999 || !slices.Contains(feed.Gaps, tail) {
				t.Errorf("through = %d, gaps = %+v, want %+v", feed.ThroughMS, feed.Gaps, tail)
			}
		})
	}
}
