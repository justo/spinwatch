//go:build 386 || amd64

package ebpf

import (
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"
	"time"
)

// fakeBuffer is an inner hash; the "kernel" writes into whichever one the slot holds.
type fakeBuffer[K comparable, V any] struct {
	rows                 map[K]V
	failRead, failDelete bool
}

func newFakeBuffer[K comparable, V any]() *fakeBuffer[K, V] {
	return &fakeBuffer[K, V]{rows: map[K]V{}}
}

func (b *fakeBuffer[K, V]) readAll() ([]row[K, V], error) {
	if b.failRead {
		return nil, errors.New("read failed")
	}
	var out []row[K, V]
	for k, v := range b.rows {
		out = append(out, row[K, V]{k, v})
	}
	return out, nil
}

func (b *fakeBuffer[K, V]) deleteKeys(keys []K) error {
	if b.failDelete {
		return errors.New("delete failed")
	}
	for _, k := range keys {
		delete(b.rows, k)
	}
	return nil
}

type fakeSlot[K comparable, V any] struct {
	live     *fakeBuffer[K, V]
	failSwap bool
	a, b     *fakeBuffer[K, V]
}

func newFakeStream[K comparable, V any](name Stream, mono func() uint64) (*stream[K, V], *fakeSlot[K, V]) {
	slot := &fakeSlot[K, V]{a: newFakeBuffer[K, V](), b: newFakeBuffer[K, V]()}
	slot.live = slot.a
	s := &stream[K, V]{
		name: name,
		install: func(next buffer[K, V]) error {
			if slot.failSwap {
				return errors.New("map update failed")
			}
			slot.live = next.(*fakeBuffer[K, V])
			return nil
		},
		live:  slot.a,
		spare: slot.b,
		mono:  mono,
	}
	return s, slot
}

func counter(start uint64) func() uint64 {
	n := start
	return func() uint64 { n += 1_000; return n }
}

func TestStreamDeliversEachRowExactlyOnce(t *testing.T) {
	s, slot := newFakeStream[int, int](StreamExecs, counter(0))
	seen := map[int]int{}
	next := 0
	for range 20 {
		for range 3 {
			slot.live.rows[next] = next
			next++
		}
		rows, err := s.drain()
		if err != nil {
			t.Fatal(err)
		}
		for _, r := range rows {
			seen[r.key]++
		}
	}
	for k := range next {
		if seen[k] != 1 {
			t.Fatalf("row %d delivered %d times", k, seen[k])
		}
	}
}

func TestAFailedSwapDefersWithoutLoss(t *testing.T) {
	s, slot := newFakeStream[int, int](StreamExecs, counter(0))
	slot.live.rows[1] = 1
	slot.failSwap = true
	rows, err := s.drain()
	if err == nil || !strings.Contains(err.Error(), "deferred") || len(rows) != 0 || s.through != 0 {
		t.Fatalf("rows %v err %v through %d", rows, err, s.through)
	}
	slot.failSwap = false
	slot.live.rows[2] = 2
	rows, err = s.drain()
	if err != nil || len(rows) != 2 {
		t.Fatalf("after the swap recovered: rows %v err %v", rows, err)
	}
}

func TestADirtySpareIsEmptiedBeforeItGoesLive(t *testing.T) {
	s, slot := newFakeStream[int, int](StreamExecs, counter(0))
	slot.live.rows[1] = 1
	slot.a.failDelete = true
	if rows, err := s.drain(); err != nil || len(rows) != 1 {
		t.Fatalf("first drain: %v %v", rows, err)
	}
	if !s.spareDirty {
		t.Fatal("undeleted rows not noticed")
	}
	slot.b.rows[2] = 2 // kernel writes into the new live buffer

	// The stale row must not reach the kernel's next buffer, or it is delivered twice.
	if _, err := s.drain(); err == nil || !strings.Contains(err.Error(), "spare buffer not empty") {
		t.Fatalf("swapped in a dirty spare: %v", err)
	}
	slot.a.failDelete = false
	rows, err := s.drain()
	if err != nil || len(rows) != 1 || rows[0].key != 2 {
		t.Fatalf("rows %v err %v", rows, err)
	}
	if len(slot.a.rows) != 0 && slot.live != slot.a {
		t.Error("stale row left behind")
	}
}

func TestAFailedReadReportsLossAndCleansUp(t *testing.T) {
	s, slot := newFakeStream[int, int](StreamExecs, counter(0))
	slot.live.rows[1] = 1
	slot.a.failRead = true
	if _, err := s.drain(); err == nil || !strings.Contains(err.Error(), "lost") {
		t.Fatalf("err %v", err)
	}
	slot.a.failRead = false
	if _, err := s.drain(); err != nil {
		t.Fatal(err)
	}
	if len(slot.a.rows) != 0 {
		t.Errorf("lost rows %v were not cleared before reuse", slot.a.rows)
	}
}

func TestFoldReducesPerCPUCounts(t *testing.T) {
	f := fold([]spinwatchCounts{
		{},
		{Events: 2, Bytes: 10, FirstNs: 500, LastNs: 900},
		{Events: 1, Bytes: 5, FirstNs: 300, LastNs: 300},
		{},
	})
	if f.events != 3 || f.bytes != 15 || f.first != 300 || f.last != 900 {
		t.Errorf("%+v", f)
	}
}

func TestCollectorSeparatesActivityByCgroup(t *testing.T) {
	f := newFixture(t, false)
	key := spinwatchActivityKey{Proc: spinwatchProcess{Tgid: 42, StartNs: 1}, DatasetId: f.tank, Op: uint32(OpRead)}
	key.Proc.CgroupId = 3
	f.activity.live.rows[key] = perCPU{{Events: 4, FirstNs: 10, LastNs: 20}}
	key.Proc.CgroupId = 5
	f.activity.live.rows[key] = perCPU{{Events: 7, FirstNs: 30, LastNs: 40}}

	rows := f.c.drain().Activity
	if len(rows) != 2 || rows[0].CgroupID != 3 || rows[0].Events != 4 || rows[1].CgroupID != 5 || rows[1].Events != 7 {
		t.Fatalf("activity %+v", rows)
	}
}

func int8s(s string) []int8 {
	out := make([]int8, len(s))
	for i := range s {
		out[i] = int8(s[i])
	}
	return out
}

func TestDecodeArgv(t *testing.T) {
	var raw [argvLen]int8
	copy(raw[:], int8s("rsync\x00--password=hunter2\x00/mnt/tank\x00"))
	args, truncated := decodeArgv(raw[:], 35, 35)
	if truncated || len(args) != 3 || args[0] != "rsync" || strings.Contains(args[1], "hunter2") {
		t.Errorf("%q truncated=%v", args, truncated)
	}
	if args, truncated := decodeArgv(raw[:], 30, 35); !truncated || len(args) != 2 {
		t.Errorf("an area longer than what was read: %q truncated=%v, want the cut argument dropped", args, truncated)
	}
	if args, _ := decodeArgv(raw[:], 9999, 35); len(args) != 3 {
		t.Errorf("an out-of-range length was not clamped: %q", args)
	}
}

type fixture struct {
	c        *collector
	activity *fakeSlot[spinwatchActivityKey, perCPU]
	bytes    *fakeSlot[spinwatchActivityKey, perCPU]
	execs    *fakeSlot[spinwatchExecKey, spinwatchExecRecord]
	calls    []uint64
	drops    []uint64
	skips    []uint64
	tank     uint32
}

// fakeStash is zpl_calls; remove fails for tids in gone, as if the call returned meanwhile.
type fakeStash struct {
	calls map[uint32]spinwatchZplCall
	gone  map[uint32]bool
}

func (s *fakeStash) entries() (map[uint32]spinwatchZplCall, error) { return maps.Clone(s.calls), nil }

func (s *fakeStash) remove(tid uint32) (bool, error) {
	if s.gone[tid] {
		return false, nil
	}
	delete(s.calls, tid)
	return true, nil
}

func newFixture(t *testing.T, withBytes bool) *fixture {
	return newFixtureOn(t, &collector{}, withBytes)
}

// newFixtureOn fills c, which may sit inside a Capture, with fake buffers and counters.
func newFixtureOn(t *testing.T, c *collector, withBytes bool) *fixture {
	t.Helper()
	f := &fixture{c: c, calls: make([]uint64, hookCount), drops: make([]uint64, dropCount), skips: make([]uint64, hookCount)}
	mono := counter(10 * uint64(time.Second))
	var last uint64
	tick := func() uint64 { last = mono(); return last }
	datasets := newBindings[Dataset]()
	w := newFakeFilter[uint32]()
	if err := syncFilter(datasets, []Dataset{{Dev{0, 50}, "tank/media"}}, devKey, w); err != nil {
		t.Fatal(err)
	}
	f.tank = w.entries[50]
	c.counters = func() (calls, drops, skips []uint64, err error) {
		return slices.Clone(f.calls), slices.Clone(f.drops), slices.Clone(f.skips), nil
	}
	c.devSample = func() (uint32, error) { return 50, nil }
	c.decode = decoder{datasets: datasets, pools: newBindings[string]()}
	c.mono = tick
	c.now = func() time.Time { return time.Unix(1_000_000, 0).Add(time.Duration(last)) } // moves with mono
	c.lossSince = tick()
	f.c.activity, f.activity = newFakeStream[spinwatchActivityKey, perCPU](StreamActivity, tick)
	f.c.execs, f.execs = newFakeStream[spinwatchExecKey, spinwatchExecRecord](StreamExecs, tick)
	if withBytes {
		f.c.transfers, f.bytes = newFakeStream[spinwatchActivityKey, perCPU](StreamBytes, tick)
	}
	return f
}

func TestCollectorDecodesAndAttributesLoss(t *testing.T) {
	f := newFixture(t, true)
	key := spinwatchActivityKey{Proc: spinwatchProcess{Tgid: 42, CgroupId: 3, Comm: [16]int8{'c', 'p'}}, DatasetId: f.tank, Op: uint32(OpRead)}
	f.activity.live.rows[key] = perCPU{{Events: 4, FirstNs: 9 * uint64(time.Second), LastNs: 9 * uint64(time.Second)}}
	f.activity.live.rows[spinwatchActivityKey{DatasetId: f.tank}] = perCPU{{}} // created, never counted
	f.calls[HookRead] = 10
	f.drops[DropActivityFull], f.drops[DropTxgWritersFull], f.drops[DropRWCallUnpaired] = 2, 5, 3

	snap := f.c.drain()
	if len(snap.Activity) != 1 {
		t.Fatalf("activity %+v", snap.Activity)
	}
	a := snap.Activity[0]
	if a.Dataset.Name != "tank/media" || a.Comm != "cp" || a.CgroupID != 3 || a.Events != 4 || a.Op != OpRead {
		t.Errorf("%+v", a)
	}
	if want := time.Unix(1_000_000, 0).Add(9 * time.Second); a.First.Sub(want).Abs() > time.Millisecond {
		t.Errorf("first %v, want %v", a.First, want)
	}
	// The swap follows the drain's anchor, so its watermark sits just after At.
	if th := snap.Through[StreamActivity]; !th.After(a.First) || th.Sub(snap.At).Abs() > time.Millisecond {
		t.Errorf("through %v, want after %v and near %v", th, a.First, snap.At)
	}
	if snap.Dropped[StreamActivity] != 2 || snap.Dropped[StreamBytes] != 3 {
		t.Errorf("dropped %v", snap.Dropped)
	}
	if _, ok := snap.Dropped[StreamTxgWriters]; ok {
		t.Error("loss reported for a stream that is off")
	}
	if want := map[Drop]uint64{DropActivityFull: 2, DropTxgWritersFull: 5, DropRWCallUnpaired: 3}; !maps.Equal(snap.Drops, want) {
		t.Errorf("drops by reason %v, want %v", snap.Drops, want)
	}
	if _, ok := snap.Through[StreamTxgWriters]; ok || snap.TxgWriters != nil {
		t.Error("an off unit appears in the snapshot")
	}
	if snap.DevSample != (Dev{0, 50}) || snap.HookCalls[HookRead] != 10 {
		t.Errorf("dev %v calls %v", snap.DevSample, snap.HookCalls)
	}

	f.calls[HookRead] = 12
	again := f.c.drain()
	if len(again.Activity) != 0 || again.HookCalls[HookRead] != 2 || len(again.Dropped) != 0 {
		t.Errorf("second drain: activity %v calls %v dropped %v", again.Activity, again.HookCalls, again.Dropped)
	}
	if again.DroppedSince.After(snap.DroppedUntil) || !again.DroppedUntil.After(snap.DroppedUntil) {
		t.Errorf("loss windows leave a gap: %v..%v then %v..%v", snap.DroppedSince, snap.DroppedUntil, again.DroppedSince, again.DroppedUntil)
	}
}

// A drop counted after a stream's swap but before the counter read belongs to the next
// buffer's interval; the loss window must say it reaches past Through.
func TestLossCountedAfterTheSwapIsInsideTheReportedWindow(t *testing.T) {
	f := newFixture(t, false)
	counters := f.c.counters
	var observed time.Time
	f.c.counters = func() (calls, drops, skips []uint64, err error) {
		f.c.mono()
		observed = f.c.now()
		f.drops[DropActivityFull]++ // the new buffer fills during this read
		return counters()
	}
	snap := f.c.drain()
	if snap.Dropped[StreamActivity] != 1 || snap.DroppedUntil.Before(observed) || !snap.DroppedUntil.After(snap.Through[StreamActivity]) {
		t.Errorf("dropped %v until %v, through %v", snap.Dropped, snap.DroppedUntil, snap.Through[StreamActivity])
	}
}

func TestProgramsTheKernelSkippedAreLossOnTheStreamsTheyFeed(t *testing.T) {
	f := newFixture(t, true)
	f.skips[HookRead], f.skips[HookExec], f.skips[HookCreate], f.skips[HookTxCommit] = 7, 2, 1, 4
	snap := f.c.drain()
	if want := map[Stream]uint64{StreamActivity: 8, StreamExecs: 2, StreamBytes: 7}; !maps.Equal(snap.Dropped, want) {
		t.Errorf("dropped %v, want %v and nothing for streams that are off", snap.Dropped, want)
	}
	if snap.Drops[DropProgramSkipped] != 14 {
		t.Errorf("drops by reason %v, want 14 skipped", snap.Drops)
	}
	if again := f.c.drain(); len(again.Dropped) != 0 || len(again.Drops) != 0 {
		t.Errorf("the same skips were counted again: %v %v", again.Dropped, again.Drops)
	}
}

func TestTheSweepCountsCallsWhoseReturnNeverCame(t *testing.T) {
	f := newFixture(t, true)
	now := 20 * uint64(time.Minute)
	f.c.mono = func() uint64 { return now }
	old := now - uint64(stashMaxAge) - 1
	f.c.stash = &fakeStash{
		calls: map[uint32]spinwatchZplCall{
			1: {StartNs: old, Hook: uint32(HookWrite)},
			2: {StartNs: old, Hook: uint32(HookMkdir)},
			3: {StartNs: now - 1, Hook: uint32(HookRead)}, // in flight
			4: {StartNs: old, Hook: uint32(HookRead)},     // returned while the sweep looked
		},
		gone: map[uint32]bool{4: true},
	}
	snap := f.c.drain()
	if snap.Dropped[StreamBytes] != 1 {
		t.Errorf("dropped %v, want the old write lost from bytes", snap.Dropped)
	}
	if _, ok := f.c.stash.(*fakeStash).calls[3]; !ok {
		t.Error("an in-flight call was swept")
	}
}

func TestCollectorWithoutTheBytesUnitReportsNoBytesLoss(t *testing.T) {
	f := newFixture(t, false)
	f.calls[HookRead] = 10
	f.drops[DropBytesFull] = 1
	snap := f.c.drain()
	if _, ok := snap.Dropped[StreamBytes]; ok {
		t.Errorf("dropped %v", snap.Dropped)
	}
}

func TestCollectorDecodesExecs(t *testing.T) {
	f := newFixture(t, false)
	var rec spinwatchExecRecord
	rec.Execs, rec.FirstNs, rec.LastNs, rec.ArgvLen, rec.ArgvArea = 1, 9*uint64(time.Second), 9*uint64(time.Second), 10, 10
	copy(rec.Comm[:], int8s("true"))
	copy(rec.Argv[:], int8s("/bin/true\x00"))
	f.execs.live.rows[spinwatchExecKey{StartNs: 5, Tgid: 77}] = rec
	snap := f.c.drain()
	if len(snap.Execs) != 1 {
		t.Fatalf("%+v", snap.Execs)
	}
	e := snap.Execs[0]
	if e.TGID != 77 || e.StartBoot != 5 || e.Comm != "true" || !slices.Equal(e.Argv, []string{"/bin/true"}) || e.ArgvTruncated {
		t.Errorf("%+v", e)
	}
}

func TestCounterFailureIsReportedOnEveryStream(t *testing.T) {
	f := newFixture(t, true)
	f.c.counters = func() (calls, drops, skips []uint64, err error) { return nil, nil, nil, errors.New("eperm") }
	snap := f.c.drain()
	for _, s := range []Stream{StreamActivity, StreamExecs, StreamBytes} {
		if err := snap.Errors[s]; err == nil || !strings.Contains(err.Error(), "eperm") {
			t.Errorf("%s: %v", s, err)
		}
	}
	if got := slices.Sorted(maps.Keys(snap.Errors)); len(got) != 3 {
		t.Errorf("errors on %v", got)
	}
}
