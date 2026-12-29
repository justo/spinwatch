//go:build linux && amd64

package ebpf

import (
	"errors"
	"io"
	"maps"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"golang.org/x/sys/unix"
)

// fakeTraceFS is kprobe_events: what is registered, and which events still have a perf reference.
type fakeTraceFS struct {
	registered, busy map[string]bool
	attempts         []string
}

func (f *fakeTraceFS) remove(event string) error {
	f.attempts = append(f.attempts, event)
	switch {
	case f.busy[event]:
		return unix.EBUSY
	case !f.registered[event]:
		return unix.ENOENT
	}
	delete(f.registered, event)
	return nil
}

func (f *fakeTraceFS) left() []string { return slices.Sorted(maps.Keys(f.registered)) }

// tracingOn is a capture with writers on and one return probe per event.
func tracingOn(t *testing.T, events ...string) (*Capture, *fakeTraceFS) {
	c := fakeCapture(t)
	f := &fakeTraceFS{registered: map[string]bool{"spinwatch_other/ret": true}, busy: map[string]bool{}}
	c.removeEvent = f.remove
	c.setWriterGate = func(uint32) error { return nil }
	c.report.Units = nil
	turnOn(t, c, f, events...)
	return c, f
}

func turnOn(t *testing.T, c *Capture, f *fakeTraceFS, events ...string) {
	t.Helper()
	var links []io.Closer
	for _, event := range events {
		f.registered[event] = true
		fd, err := unix.Open("/dev/null", unix.O_RDONLY|unix.O_CLOEXEC, 0)
		must(t, err)
		links = append(links, returnLink{Closer: traceReturn{
			link: writerTestLink(func() {}), perfFD: fd, remove: func() { c.removeReturnEvent(event) },
		}})
	}
	c.partLinks[partReturns] = links
	c.writerStatus(WriterOn, "")
}

func wantWriters(t *testing.T, c *Capture, state WriterState, reason string) {
	t.Helper()
	r := c.Report()
	if r.WriterState != state || (reason == "") != (r.WriterReason == "") || !strings.Contains(r.WriterReason, reason) {
		t.Fatalf("writers %s %q, want %s with reason containing %q", r.WriterState, r.WriterReason, state, reason)
	}
}

func TestBusyReturnProbesAreRemovedByALaterDrain(t *testing.T) {
	c, f := tracingOn(t, "a/ret", "b/ret", "c/ret")
	f.busy["a/ret"], f.busy["c/ret"] = true, true

	c.SetTxgWriters(false)
	wantWriters(t, c, WriterOff, "(2 left)")
	for range 3 {
		c.Drain()
	}
	wantWriters(t, c, WriterOff, "device or resource busy")

	delete(f.busy, "a/ret")
	c.Drain()
	wantWriters(t, c, WriterOff, "(1 left)")
	delete(f.busy, "c/ret")
	c.Drain()
	wantWriters(t, c, WriterOff, "")

	if left := f.left(); !slices.Equal(left, []string{"spinwatch_other/ret"}) {
		t.Errorf("registered after Off: %v", left)
	}
	done := len(f.attempts)
	c.Drain()
	if len(f.attempts) != done || slices.Contains(f.attempts, "spinwatch_other/ret") {
		t.Errorf("removal attempts %v; want only owned events, none after success", f.attempts)
	}
}

func TestEventsLeftByAKilledProbeAreRemovedAndNothingElse(t *testing.T) {
	left, live := "spinwatch_"+strings.Repeat("A2", 13)+"/ret", "spinwatch_"+strings.Repeat("B7", 13)+"/ret"
	others := []string{"spinwatch_other/ret", "kprobes/spinwatch", "spinwatch_" + strings.Repeat("a2", 13) + "/ret", left + "s"}
	c := fakeCapture(t)
	f := &fakeTraceFS{registered: map[string]bool{}, busy: map[string]bool{live: true}}
	c.removeEvent = f.remove
	var listing strings.Builder
	for _, event := range append([]string{left, live}, others...) {
		f.registered[event] = true
		listing.WriteString("r256:" + event + " zpl_iter_read\n")
	}
	if n := c.removeListedEvents([]byte(listing.String())); n != 1 {
		t.Errorf("removed %d, want 1", n)
	}
	if !slices.Equal(f.attempts, []string{left, live}) || f.registered[left] {
		t.Errorf("tried %v, still registered %v", f.attempts, f.left())
	}
	if len(c.staleEvents) != 0 {
		t.Errorf("another probe's event queued for retry: %v", c.staleEvents)
	}
}

func TestTracingTurnsOnWhileOldRemovalsArePending(t *testing.T) {
	c, f := tracingOn(t, "old/ret")
	f.busy["old/ret"] = true
	c.SetTxgWriters(false)
	c.Drain()

	turnOn(t, c, f, "new/ret")
	c.Drain()
	wantWriters(t, c, WriterOn, "")
	delete(f.busy, "old/ret")
	c.Drain()
	if left := f.left(); !slices.Equal(left, []string{"new/ret", "spinwatch_other/ret"}) {
		t.Fatalf("registered with tracing on again: %v", left)
	}
	c.SetTxgWriters(false)
	wantWriters(t, c, WriterOff, "")
	if left := f.left(); !slices.Equal(left, []string{"spinwatch_other/ret"}) {
		t.Errorf("registered after the second Off: %v", left)
	}
}

func TestCleanupKeepsTheReasonWritersFailed(t *testing.T) {
	c, f := tracingOn(t, "a/ret")
	f.busy["a/ret"] = true
	must(t, c.stopWriters())
	c.writerStatus(WriterFailed, "txg check failed")
	c.Drain()
	wantWriters(t, c, WriterFailed, "txg check failed")
	delete(f.busy, "a/ret")
	c.Drain()
	wantWriters(t, c, WriterFailed, "txg check failed")
	if f.registered["a/ret"] {
		t.Error("event still registered")
	}
}

func TestOneRetryPassIsBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c := fakeCapture(t)
		tried := map[string]bool{}
		c.removeEvent = func(event string) error {
			tried[event] = true
			time.Sleep(removalBudget / 2)
			return unix.EBUSY
		}
		c.staleEvents = []string{"a/ret", "b/ret", "c/ret", "d/ret"}
		start := time.Now()
		c.Drain()
		if took := time.Since(start); took > 2*removalBudget || len(tried) == 4 {
			t.Errorf("one drain spent %v on %d removals", took, len(tried))
		}
		c.Drain()
		if len(tried) != 4 || len(c.staleEvents) != 4 {
			t.Errorf("after two drains tried %v, kept %v", tried, c.staleEvents)
		}
	})
}

func TestCloseRetriesRemovalsForABoundedTime(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		c, f := tracingOn(t, "a/ret")
		f.busy["a/ret"] = true
		freed := time.Now().Add(120 * time.Millisecond)
		c.removeEvent = func(event string) error {
			f.busy[event] = time.Now().Before(freed)
			return f.remove(event)
		}
		if err := c.Close(); err != nil || f.registered["a/ret"] {
			t.Errorf("close: %v; registered %v", err, f.left())
		}

		c, f = tracingOn(t, "b/ret")
		f.busy["b/ret"] = true
		start := time.Now()
		err := c.Close()
		if !errors.Is(err, unix.EBUSY) || !strings.Contains(err.Error(), "b/ret") {
			t.Errorf("close with a busy event: %v", err)
		}
		if took := time.Since(start); took > closeRemovalWait+100*time.Millisecond {
			t.Errorf("close took %v", took)
		}
		attempts := len(f.attempts)
		c.Drain()
		if len(f.attempts) != attempts {
			t.Error("a drain after Close touched tracefs")
		}
	})
}
