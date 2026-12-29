//go:build linux && amd64

package ebpf

import (
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/cilium/ebpf"
)

// writingCapture is a Capture with both units on, whose gate and link changes land in events.
func writingCapture(t *testing.T) (c *Capture, slot *fakeSlot[spinwatchTxgWriterKey, perCPU], events *[]string) {
	c = fakeCapture(t)
	events = &[]string{}
	record := func(event string) { *events = append(*events, event) }
	c.bytes = true
	c.setWriterGate = func(generation uint32) error {
		if generation != 0 {
			t.Errorf("gate opened with %d while stopping", generation)
		}
		record("gate closed")
		return nil
	}
	c.txgWriters, slot = newFakeStream[spinwatchTxgWriterKey, perCPU](StreamTxgWriters, c.mono)
	c.stash = &fakeStash{}
	for _, p := range unitParts[UnitTxgWriters] {
		c.partLinks[p] = []io.Closer{writerTestLink(func() { record(string(p) + " detached") })}
	}
	c.beginWriterGeneration()
	c.writerStatus(WriterOn, "")
	return c, slot, events
}

func TestStoppingWritersClosesTheGateFirstAndKeepsSharedReturns(t *testing.T) {
	c, slot, events := writingCapture(t)
	started := c.writerStarted
	c.SetTxgWriters(false)
	wantWriters(t, c, WriterOff, "")
	if want := []string{"gate closed", "txg detached"}; !slices.Equal(*events, want) {
		t.Errorf("stopping did %v, want %v: bytes still needs the read and write returns", *events, want)
	}

	key := spinwatchTxgWriterKey{DatasetId: 1, Txg: 99}
	slot.live.rows[key] = perCPU{{Events: 1, FirstNs: started + 1, LastNs: started + 1}}
	c.decode.pools.commitAdd("tank", 1)
	syncs, syncSlot := newFakeStream[spinwatchTxgKey, perCPU](StreamTxgSyncs, c.mono)
	c.txgSyncs = syncs
	syncSlot.live.rows[spinwatchTxgKey{PoolId: 1, Txg: 99}] = perCPU{{Events: 1, FirstNs: started + 1, LastNs: started + 1}}
	last := c.Drain()
	if len(last.TxgWriters) != 1 || !last.TxgWriters[0].Verified || last.WriterLossFrom.IsZero() || !last.WritersSettled.IsZero() {
		t.Errorf("the drain after Off: rows %+v, loss from %v, settled %v", last.TxgWriters, last.WriterLossFrom, last.WritersSettled)
	}
	next := c.Drain()
	if _, on := next.Through[StreamTxgWriters]; on || !next.WriterLossFrom.IsZero() || c.stash == nil {
		t.Errorf("a later drain still has writers (through %v, loss from %v) or lost the bytes stash", next.Through, next.WriterLossFrom)
	}
}

func TestAGateThatWillNotCloseStillDetachesAndIsRetried(t *testing.T) {
	c, _, events := writingCapture(t)
	refuse := true
	closeGate := c.setWriterGate
	c.setWriterGate = func(generation uint32) error {
		if refuse {
			return errors.New("gate refused")
		}
		return closeGate(generation)
	}
	c.SetTxgWriters(false)
	wantWriters(t, c, WriterFailed, "gate refused")
	if !slices.Equal(*events, []string{"txg detached"}) {
		t.Errorf("events %v", *events)
	}
	if snap := c.Drain(); snap.WriterLossFrom.IsZero() {
		t.Error("the stop's writer loss was not reported")
	}
	refuse = false
	c.SetTxgWriters(false)
	wantWriters(t, c, WriterOff, "")
	if !slices.Equal(*events, []string{"txg detached", "gate closed"}) {
		t.Errorf("events after the retry %v", *events)
	}
}

func TestAFailedTxgCheckStopsWritersAndServesNoneOfTheirRows(t *testing.T) {
	c, slot, events := writingCapture(t)
	c.decode.pools.commitAdd("tank", 1)
	syncs, syncSlot := newFakeStream[spinwatchTxgKey, perCPU](StreamTxgSyncs, c.mono)
	c.txgSyncs = syncs
	at := perCPU{{Events: 1, FirstNs: c.writerStarted, LastNs: c.writerStarted}}
	syncSlot.live.rows[spinwatchTxgKey{PoolId: 1, Txg: 1000}] = at
	for txg := range uint64(3) {
		slot.live.rows[spinwatchTxgWriterKey{DatasetId: 1, Txg: 5000 + txg}] = at
	}
	snap := c.Drain()
	if err := snap.Errors[StreamTxgWriters]; snap.TxgWriters != nil || err == nil || !strings.Contains(err.Error(), "unit stopped") {
		t.Errorf("served %+v with error %v", snap.TxgWriters, err)
	}
	if snap.WriterLossFrom.IsZero() || !snap.WritersSettled.IsZero() {
		t.Errorf("loss from %v, settled %v", snap.WriterLossFrom, snap.WritersSettled)
	}
	wantWriters(t, c, WriterFailed, "outside")
	if want := []string{"gate closed", "txg detached"}; !slices.Equal(*events, want) {
		t.Errorf("events %v, want %v", *events, want)
	}
	if after := c.Drain(); after.Errors[StreamTxgWriters] != nil || after.Errors[StreamBytes] != nil {
		t.Errorf("errors after the stop: %v", after.Errors)
	}
}

func TestWritersOfTxgsThatSyncDuringADrainAreVerified(t *testing.T) {
	c, writers, _ := writingCapture(t)
	c.decode.pools.commitAdd("tank", 1)
	stream, syncs := newFakeStream[spinwatchTxgKey, perCPU](StreamTxgSyncs, c.mono)
	c.txgSyncs = stream
	at := perCPU{{Events: 1, FirstNs: c.writerStarted, LastNs: c.writerStarted}}
	txg := uint64(1000)
	// After each swap the pool syncs ten more txgs, each with a writer.
	busy := func() {
		for range 10 {
			txg++
			syncs.live.rows[spinwatchTxgKey{PoolId: 1, Txg: txg}] = at
			writers.live.rows[spinwatchTxgWriterKey{DatasetId: 1, Txg: txg}] = at
		}
	}
	swapSyncs, swapWriters := c.txgSyncs.install, c.txgWriters.install
	c.txgSyncs.install = func(next buffer[spinwatchTxgKey, perCPU]) error { defer busy(); return swapSyncs(next) }
	c.txgWriters.install = func(next buffer[spinwatchTxgWriterKey, perCPU]) error { defer busy(); return swapWriters(next) }
	busy()
	for range 3 {
		snap := c.Drain()
		if err := snap.Errors[StreamTxgWriters]; err != nil || len(snap.TxgWriters) < 10 {
			t.Fatalf("%d writer rows, error %v", len(snap.TxgWriters), err)
		}
		for _, w := range snap.TxgWriters {
			if !w.Verified {
				t.Errorf("txg %d unverified", w.Txg)
			}
		}
	}
}

func TestTheGenerationNeverWrapsToAClosedGate(t *testing.T) {
	c := fakeCapture(t)
	c.writerGeneration = ^uint32(0)
	c.beginWriterGeneration()
	if c.writerGeneration != 1 {
		t.Errorf("generation %d", c.writerGeneration)
	}
}

func TestAPoolNameThatCannotBeWatchedChangesNothing(t *testing.T) {
	c := fakeCapture(t)
	// No kernel maps are behind this capture, so reaching the filter would panic.
	if err := c.SetWatchedPools([]string{"tank", strings.Repeat("p", maxPoolName+1)}); !errors.Is(err, ErrPoolNameTooLong) {
		t.Errorf("err %v", err)
	}
	if _, watched := c.decode.pools.active["tank"]; watched {
		t.Error("the valid name was kept from a refused set")
	}
	must(t, c.Close())
	if err := c.SetWatchedDatasets(nil); err != ErrClosed {
		t.Errorf("SetWatchedDatasets after Close: %v", err)
	}
}

// A plain directory stands in for tracefs: the created event has no id file, so attaching fails.
func TestAReturnProbeThatCannotAttachRemovesItsEvent(t *testing.T) {
	dir := t.TempDir()
	events := filepath.Join(dir, "kprobe_events")
	must(t, os.WriteFile(events, nil, 0o600))
	tracefs, err := os.Open(dir)
	must(t, err)
	defer tracefs.Close()
	c := &Capture{log: slog.New(slog.DiscardHandler), tracefs: tracefs}
	c.removeEvent = func(event string) error { return writeTraceProbe(c.tracefs, "-:"+event) }

	if l, err := c.attachTraceReturn("zpl_create", &ebpf.Program{}); l != nil || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("link %v, err %v", l, err)
	}
	commands, err := os.ReadFile(events)
	must(t, err)
	m := regexp.MustCompile(`^r256:(spinwatch_[A-Z2-7]+/ret) zpl_create\n-:(\S+)\n$`).FindSubmatch(commands)
	if m == nil || string(m[1]) != string(m[2]) || len(c.staleEvents) != 0 {
		t.Errorf("tracefs commands %q, stale %v", commands, c.staleEvents)
	}
}

func TestTraceEventID(t *testing.T) {
	dir := t.TempDir()
	must(t, os.MkdirAll(filepath.Join(dir, "events/a/ret"), 0o700))
	id := filepath.Join(dir, "events/a/ret/id")
	tracefs, err := os.Open(dir)
	must(t, err)
	defer tracefs.Close()
	must(t, os.WriteFile(id, []byte("2048\n"), 0o600))
	if got, err := traceEventID(tracefs, "a/ret"); err != nil || got != 2048 {
		t.Errorf("id %d, err %v", got, err)
	}
	must(t, os.WriteFile(id, []byte("\n"), 0o600))
	if _, err := traceEventID(tracefs, "a/ret"); err == nil {
		t.Error("accepted an empty id")
	}
}
