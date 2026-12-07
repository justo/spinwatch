//go:build linux && amd64

package ebpf

import (
	"io"
	"log/slog"
	"sync"
	"testing"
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
	c.stopUnitLocked(UnitTxgWriters, "txg check failed")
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
					c.stopUnitLocked(UnitTxgWriters, "stopped")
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
