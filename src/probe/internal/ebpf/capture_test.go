//go:build linux && amd64

package ebpf

import (
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"
)

// fakeCapture is a Capture over fake buffers, with both units reported on and no kernel.
func fakeCapture(t *testing.T) *Capture {
	c := &Capture{
		log:       slog.New(slog.DiscardHandler),
		partLinks: map[part][]io.Closer{},
		report:    Report{Verdict: VerdictOK, Units: []UnitStatus{{Unit: UnitBytes, On: true}, {Unit: UnitTxgWriters, On: true}}},
	}
	newFixtureOn(t, &c.collector, true)
	return c
}

func TestAReportHandedOutNeverChanges(t *testing.T) {
	c := fakeCapture(t)
	r := c.Report()
	c.mu.Lock()
	c.writerStatus(WriterFailed, "txg check failed")
	c.mu.Unlock()
	if !r.Units[1].On {
		t.Error("an earlier Report saw a later unit stop")
	}
	if now := c.Report(); now.Units[1].On || now.Units[1].Reason != "txg check failed" || !now.Units[0].On {
		t.Errorf("after the stop: %+v", now.Units)
	}
}

// Run with -race where cgo is available: status reads, unit stops, drains and Close at once.
func TestLifecycleCallsAreSafeTogether(t *testing.T) {
	c := fakeCapture(t)
	var wg sync.WaitGroup
	for i := range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := range 200 {
				switch i {
				case 0:
					c.Drain()
				case 1:
					_ = c.Report().Units
				case 2:
					c.mu.Lock()
					c.writerStatus(WriterFailed, "stopped")
					c.mu.Unlock()
				case 3:
					if n == 100 {
						c.Close()
					}
				}
			}
		}()
	}
	wg.Wait()
	if s := c.Drain(); s.Activity != nil || len(s.Through) != 0 {
		t.Errorf("drain after Close: %+v", s)
	}
	if err := c.SetWatchedPools([]string{"tank"}); err != ErrClosed {
		t.Errorf("SetWatchedPools after Close: %v", err)
	}
}

func TestWriterWatermarkWaitsForCommittedCallsAndLossReachesBack(t *testing.T) {
	c := &Capture{log: slog.New(slog.DiscardHandler), partLinks: map[part][]io.Closer{}, report: Report{Verdict: VerdictOK, WriterState: WriterOn}}
	f := newFixtureOn(t, &c.collector, false)
	c.txgWriters, _ = newFakeStream[spinwatchTxgWriterKey, perCPU](StreamTxgWriters, c.mono)
	c.beginWriterGeneration()
	started, generation := c.writerStarted, c.writerGeneration
	stash := &fakeStash{calls: map[uint32]spinwatchZplCall{
		1: {StartNs: started + 500, WriterGeneration: generation, TxgSpan: 1},
		2: {StartNs: started + 100, WriterGeneration: generation},
		3: {StartNs: started + 100, WriterGeneration: generation - 1, TxgSpan: 1},
	}}
	c.stash = stash
	wall := func(mono uint64) time.Time { return time.Unix(1_000_000, 0).Add(time.Duration(mono)) }
	near := func(got, want time.Time) bool { return got.Sub(want).Abs() <= time.Microsecond }

	first := c.Drain()
	if !near(first.WritersSettled, wall(started+499)) || !first.WriterLossFrom.IsZero() {
		t.Fatalf("settled %v with a committed call open since %v; loss from %v", first.WritersSettled, wall(started+500), first.WriterLossFrom)
	}
	delete(stash.calls, 1)
	second := c.Drain()
	if !second.WritersSettled.After(first.WritersSettled.Add(time.Microsecond)) ||
		!second.WritersSettled.Before(second.Through[StreamTxgWriters]) {
		t.Fatalf("settled %v after the call returned; previous %v, through %v",
			second.WritersSettled, first.WritersSettled, second.Through[StreamTxgWriters])
	}
	f.drops[DropTxgWritersFull]++
	third := c.Drain()
	if !near(third.WriterLossFrom, second.WritersSettled) || !third.WriterLossTo.After(second.Through[StreamTxgWriters]) {
		t.Fatalf("writer loss %v..%v, want it to reach back to %v", third.WriterLossFrom, third.WriterLossTo, second.WritersSettled)
	}
}
