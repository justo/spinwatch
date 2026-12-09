package txg

import (
	"fmt"
	"io"
	"log/slog"
	"slices"
	"strings"
	"testing"
	"time"
)

// ring renders a txgs kstat holding committed txgs from..to, each writing what
// `written` gives it, in the column layout of test/hostsim/testdata/txgs. The
// instance offsets every birth, as a different pool's txgs would be born apart.
func ring(instance, from, to uint64, written map[uint64]uint64) string {
	var b strings.Builder
	b.WriteString("39 0 0x01 -1 0 0 0\ntxg      birth            state ndirty       nread        nwritten\n")
	for txg := from; txg <= to; txg++ {
		fmt.Fprintf(&b, "%d  %d  C  0  0  %d\n", txg, instance+txg*1000, written[txg])
	}
	fmt.Fprintf(&b, "%d  %d  O  0  0  0\n", to+1, instance+(to+1)*1000)
	return b.String()
}

func outcomeSensor(kstat *string, store *Store, ledger *Ledger) *Sensor {
	s := NewSensor(store, ledger, func() []string { return []string{"tank"} }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.readFn = func(string) (string, error) { return *kstat, nil }
	return s
}

func writtenTxgs(o Outcomes) []uint64 {
	txgs := []uint64{}
	for _, s := range o.Written {
		txgs = append(txgs, s.Txg)
	}
	return txgs
}

func TestLedger_AnswersEachAskedTxgFromTheKstat(t *testing.T) {
	kstat := ring(0, 480, 490, nil)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, NewStore(10), ledger)
	s.sample()
	kstat = ring(0, 485, 495, map[uint64]uint64{492: 4096})
	s.sample()

	got := ledger.Lookup("tank", []uint64{479, 491, 492, 496})
	if !slices.Equal(got.Idle, []uint64{491}) || !slices.Equal(writtenTxgs(got), []uint64{492}) {
		t.Fatalf("outcomes = %+v, want 491 idle, 492 written, 479 and 496 unknown", got)
	}
	if got.Written[0].Nwritten != 4096 || got.Written[0].Pool != "tank" || got.SinceMs == 0 {
		t.Fatalf("written = %+v since %d, want tank's 4096 B and a tracking start", got.Written[0], got.SinceMs)
	}
	if other := ledger.Lookup("pool2", []uint64{491}); len(other.Idle)+len(other.Written) != 0 || other.SinceMs != 0 {
		t.Fatalf("pool2 = %+v, want nothing known", other)
	}
}

// #660 review: a row missing nwritten read as 0, and a hole was covered across.
func TestLedger_MalformedRowsAreNeverIdle(t *testing.T) {
	kstat := ring(0, 480, 490, nil)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, NewStore(10), ledger)
	s.sample()
	kstat = strings.NewReplacer(
		"491  491000  C  0  0  0\n", "491  491000  C  0  0\n",
		"492  492000  C  0  0  0\n", "49x  492000  C  0  0  0\n",
		"493  493000  C  0  0  0\n", "493  -  C  0  0  0\n",
	).Replace(ring(0, 485, 495, nil))
	s.sample()

	got := ledger.Lookup("tank", []uint64{490, 491, 492, 493, 494})
	if !slices.Equal(got.Idle, []uint64{490, 494}) || len(got.Written) != 0 {
		t.Fatalf("outcomes = %+v, want only the complete rows 490 and 494 idle", got)
	}
}

// #660 review: a pool imported under the same name inherited the old pool's idle txgs.
func TestLedger_SameNameImportForgetsTheOldPool(t *testing.T) {
	kstat := ring(0, 485, 495, map[uint64]uint64{494: 512})
	store := NewStore(10)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, store, ledger)
	s.sample()
	before := ledger.Lookup("tank", []uint64{492})
	if !slices.Equal(before.Idle, []uint64{492}) {
		t.Fatalf("old pool: %+v, want 492 idle", before)
	}

	time.Sleep(2 * time.Millisecond)
	kstat = ring(7, 488, 496, map[uint64]uint64{492: 4096})
	s.sample()
	after := ledger.Lookup("tank", []uint64{492})
	if len(after.Idle) != 0 || !slices.Equal(writtenTxgs(after), []uint64{492}) || after.SinceMs <= before.SinceMs {
		t.Fatalf("new pool: %+v, want 492 written and tracked since the import was seen", after)
	}
	samples := store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
	if len(samples) != 1 || samples[0].Txg != 492 || samples[0].Nwritten != 4096 {
		t.Fatalf("samples = %+v, want the new pool's write at 492 kept despite the old pool's higher txgs", samples)
	}

	kstat = ring(9, 100, 110, nil)
	s.sample()
	kstat = ring(9, 105, 115, map[uint64]uint64{112: 64})
	s.sample()
	if samples := store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute)); samples[0].Txg != 112 {
		t.Fatalf("samples = %+v, want a later write on a lower-numbered pool recorded", samples)
	}
}

func TestLedger_ARingThatSkippedPastTheLastReadStartsOver(t *testing.T) {
	kstat := ring(0, 480, 490, nil)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, NewStore(10), ledger)
	s.sample()
	kstat = ring(0, 497, 500, nil)
	s.sample()
	got := ledger.Lookup("tank", []uint64{485, 498})
	if !slices.Equal(got.Idle, []uint64{498}) {
		t.Fatalf("outcomes = %+v, want only the new ring's 498", got)
	}
}

// #660 review: an evicted sample retracted coverage after core had read it. Idle
// txgs live apart from samples, and a txg aged out of the ledger is unknown.
func TestLedger_EvictionForgetsRatherThanIdles(t *testing.T) {
	kstat := ring(0, 1, 3, map[uint64]uint64{2: 4096})
	store := NewStore(1)
	ledger := NewLedger(4)
	s := outcomeSensor(&kstat, store, ledger)
	s.atStart = map[string]bool{}
	s.sample()
	kstat = ring(0, 2, 6, map[uint64]uint64{2: 4096, 5: 64})
	s.sample()

	if samples := store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute)); samples[0].Txg != 5 {
		t.Fatalf("samples = %+v, want 2 evicted by 5", samples)
	}
	got := ledger.Lookup("tank", []uint64{1, 2, 5, 6})
	if !slices.Equal(writtenTxgs(got), []uint64{5}) || !slices.Equal(got.Idle, []uint64{6}) {
		t.Fatalf("outcomes = %+v, want 1 and 2 aged out as unknown", got)
	}
}

func TestLedger_IdleTxgsNeverCrowdOutSamples(t *testing.T) {
	kstat := ring(0, 1, 10, map[uint64]uint64{2: 4096})
	store := NewStore(1)
	s := outcomeSensor(&kstat, store, NewLedger(0))
	s.atStart = map[string]bool{}
	s.sample()
	for to := uint64(20); to <= 200; to += 10 {
		kstat = ring(0, to-15, to, map[uint64]uint64{2: 4096})
		s.sample()
	}
	if samples := store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute)); len(samples) != 1 ||
		samples[0].Txg != 2 {
		t.Fatalf("samples = %+v, want the write at 2 still served", samples)
	}
}
