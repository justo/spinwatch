package txg

import (
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const (
	txgEvery  = 5_000_000_000
	quiesceNs = 5_000
	waitNs    = 60_000
	syncNs    = 60_000
)

// A later pool instance: births share one boot-wide clock, so its txgs are born after the old pool's.
const reimported = 10_000_000_000_000

// ring renders a txgs kstat holding committed txgs from..to, each writing what `written` gives
// it, in the column layout of test/hostsim/testdata/txgs. Births start at instance.
func ring(instance, from, to uint64, written map[uint64]uint64) string {
	var b strings.Builder
	b.WriteString("39 0 0x01 -1 0 0 0\ntxg      birth            state ndirty       nread        nwritten     reads    writes   otime        qtime        wtime        stime\n")
	for txg := from; txg <= to; txg++ {
		fmt.Fprintf(&b, "%d  %d  C  0  0  %d  0  0  %d  %d  %d  %d\n", txg, instance+txg*txgEvery, written[txg], txgEvery, quiesceNs, waitNs, syncNs)
	}
	fmt.Fprintf(&b, "%d  %d  O  0  0  0  0  0  0  0  0  0\n", to+1, instance+(to+1)*txgEvery)
	return b.String()
}

// stamp is the eBPF spa_sync entry for a txg rendered by ring, with CLOCK_MONOTONIC offset from RAW.
func stamp(instance, txg uint64, offset int64) SyncStamp {
	raw := instance + txg*txgEvery + txgEvery + quiesceNs + waitNs + 10_000
	return SyncStamp{Txg: txg, Mono: uint64(int64(raw) + offset)}
}

func stamps(instance uint64, txgs ...uint64) []SyncStamp {
	out := []SyncStamp{}
	for _, txg := range txgs {
		out = append(out, stamp(instance, txg, 0))
	}
	return out
}

func outcomeSensor(kstat *string, store *Store, ledger *Ledger) *Sensor {
	s := NewSensor(store, ledger, func() []string { return []string{"tank"} }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.readFn = func(string) (string, error) { return *kstat, nil }
	s.rawToMono = func() (int64, bool) { return 0, true }
	return s
}

func writtenTxgs(o Outcomes) []uint64 {
	txgs := []uint64{}
	for _, s := range o.Written {
		txgs = append(txgs, s.Txg)
	}
	return txgs
}

func samplesOf(store *Store) []Sample {
	return store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
}

func TestLedger_AnswersEachAskedSyncFromTheKstat(t *testing.T) {
	kstat := ring(0, 480, 490, nil)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, NewStore(10), ledger)
	s.sample()
	kstat = ring(0, 485, 495, map[uint64]uint64{492: 4096})
	s.sample()

	got := ledger.Lookup("tank", stamps(0, 479, 491, 492, 496))
	if !slices.Equal(got.Idle, []uint64{491}) || !slices.Equal(writtenTxgs(got), []uint64{492}) {
		t.Fatalf("outcomes = %+v, want 491 idle, 492 written, 479 and 496 unknown", got)
	}
	if got.Written[0].Nwritten != 4096 || got.Written[0].Pool != "tank" {
		t.Fatalf("written = %+v, want tank's 4096 B", got.Written[0])
	}
	if other := ledger.Lookup("pool2", stamps(0, 491)); len(other.Idle)+len(other.Written) != 0 {
		t.Fatalf("pool2 = %+v, want nothing known", other)
	}
}

// The window is otime+qtime+wtime past birth, and birth+otime is the next txg's birth.
func TestParseTxgs_SyncWindowFollowsTheRing_Captured(t *testing.T) {
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "txgs", "pool1.txt"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	rows := parseTxgs(string(body))
	for i, row := range rows[:len(rows)-1] {
		next := rows[i+1]
		if !row.Complete || row.SyncStart <= next.Birth || row.SyncStart-next.Birth > 1_000_000 || row.SyncEnd <= row.SyncStart {
			t.Fatalf("txg %d window [%d, %d], next birth %d: want sync to start just after txg %d opens",
				row.Txg, row.SyncStart, row.SyncEnd, next.Birth, next.Txg)
		}
	}
}

// #660 review: dropping nwritten from mid-row shifted reads=0 into its place, and the row passed as idle.
func TestLedger_ARowShortOfAColumnIsNeverIdle_Captured(t *testing.T) {
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "txgs", "pool1.txt"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var wrote txgRow
	for _, row := range parseTxgs(string(body)) {
		if row.Txg == 484 {
			wrote = row
		}
	}
	const full = "706560       0            1110016      0"
	if !strings.Contains(string(body), full) || wrote.Nwritten != 1110016 {
		t.Fatalf("fixture no longer holds txg 484's write: %+v", wrote)
	}
	cut := strings.Replace(string(body), full, "706560       0            0", 1)
	for _, row := range parseTxgs(cut) {
		if row.Txg == 484 && row.Complete {
			t.Fatalf("row = %+v, want an 11-column row incomplete", row)
		}
	}
	ledger := NewLedger(0)
	ledger.Record("tank", parseTxgs(cut), time.Now(), 0)
	got := ledger.Lookup("tank", []SyncStamp{{Txg: 484, Mono: wrote.SyncStart + 1_000}})
	if len(got.Idle)+len(got.Written) != 0 {
		t.Fatalf("outcomes = %+v, want 484 unknown", got)
	}
}

// #660 review: a row missing nwritten read as 0, and a hole was covered across.
func TestLedger_MalformedRowsAreNeverIdle(t *testing.T) {
	kstat := ring(0, 480, 490, nil)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, NewStore(10), ledger)
	s.sample()
	kstat = ring(0, 485, 495, nil)
	for _, txg := range []uint64{491, 492, 493, 494} {
		birth := fmt.Sprint(txg * txgEvery)
		row := fmt.Sprintf("%d  %s  C  0  0  0  0  0  %d  %d  %d  %d\n", txg, birth, txgEvery, quiesceNs, waitNs, syncNs)
		broken := map[uint64]string{
			491: strings.Replace(row, "  C  0  0  0", "  C  0  0", 1),
			492: strings.Replace(row, fmt.Sprint(txg), "49x", 1),
			493: strings.Replace(row, birth, "-", 1),
			494: strings.Replace(row, fmt.Sprintf("  %d\n", syncNs), "  x\n", 1),
		}[txg]
		kstat = strings.Replace(kstat, row, broken, 1)
	}
	s.sample()

	got := ledger.Lookup("tank", stamps(0, 490, 491, 492, 493, 494, 495))
	if !slices.Equal(got.Idle, []uint64{490, 495}) || len(got.Written) != 0 {
		t.Fatalf("outcomes = %+v, want only the complete rows 490 and 495 idle", got)
	}
}

// #660 review: a same-name pool's sync of a txg the old pool committed idle took the old answer.
func TestLedger_ASyncTakesOnlyItsOwnPoolsAnswer(t *testing.T) {
	kstat := ring(0, 485, 495, map[uint64]uint64{494: 512})
	store := NewStore(10)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, store, ledger)
	s.sample()
	if old := ledger.Lookup("tank", stamps(0, 492)); !slices.Equal(old.Idle, []uint64{492}) {
		t.Fatalf("old pool: %+v, want 492 idle", old)
	}

	// The new pool syncs 492 before the sensor has read its ring.
	if early := ledger.Lookup("tank", stamps(reimported, 492)); len(early.Idle)+len(early.Written) != 0 {
		t.Fatalf("new pool before its ring was read: %+v, want 492 unknown", early)
	}
	kstat = ring(reimported, 488, 496, map[uint64]uint64{492: 4096})
	s.sample()
	if after := ledger.Lookup("tank", stamps(reimported, 492)); len(after.Idle) != 0 || !slices.Equal(writtenTxgs(after), []uint64{492}) {
		t.Fatalf("new pool: %+v, want 492 written", after)
	}
	if old := ledger.Lookup("tank", stamps(0, 492)); len(old.Idle)+len(old.Written) != 0 {
		t.Fatalf("old pool's sync after the import: %+v, want 492 unknown", old)
	}
	if samples := samplesOf(store); len(samples) != 1 || samples[0].Txg != 492 || samples[0].Nwritten != 4096 {
		t.Fatalf("samples = %+v, want the new pool's write at 492 kept despite the old pool's higher txgs", samples)
	}
}

func TestLedger_MatchesOnTheEBPFClock(t *testing.T) {
	const offset = -3_800_000_000 // MONOTONIC behind RAW, as after NTP slowed it
	kstat := ring(0, 480, 490, nil)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, NewStore(10), ledger)
	s.rawToMono = func() (int64, bool) { return offset, true }
	s.sample()
	if got := ledger.Lookup("tank", []SyncStamp{stamp(0, 489, offset)}); !slices.Equal(got.Idle, []uint64{489}) {
		t.Fatalf("outcomes = %+v, want 489 idle on CLOCK_MONOTONIC", got)
	}
	if got := ledger.Lookup("tank", []SyncStamp{stamp(0, 489, 0)}); len(got.Idle) != 0 {
		t.Fatalf("outcomes = %+v, want a RAW-clock stamp unmatched", got)
	}

	s.rawToMono = func() (int64, bool) { return 0, false }
	kstat = ring(0, 485, 495, nil)
	s.sample()
	if got := ledger.Lookup("tank", []SyncStamp{stamp(0, 492, offset)}); len(got.Idle) != 0 {
		t.Fatalf("outcomes = %+v, want nothing recorded without a clock reading", got)
	}
}

// #660 review: a read missing the anchor reset the sampler, which restamped old writes as new.
func TestSensor_ALedgerBreakNeverResamplesWrites(t *testing.T) {
	kstat := ring(0, 480, 490, map[uint64]uint64{485: 4096})
	store := NewStore(10)
	s := outcomeSensor(&kstat, store, NewLedger(0))
	s.atStart = map[string]bool{}
	s.sample()
	kstat = ring(0, 480, 489, map[uint64]uint64{485: 4096})
	s.sample()
	kstat = strings.Replace(ring(0, 480, 490, map[uint64]uint64{485: 4096}), fmt.Sprint(489*txgEvery), "-", 1)
	s.sample()
	if samples := samplesOf(store); len(samples) != 1 || samples[0].Txg != 485 {
		t.Fatalf("samples = %+v, want 485 sampled once", samples)
	}
}

func TestLedger_ARingThatSkippedPastTheLastReadStartsOver(t *testing.T) {
	kstat := ring(0, 480, 490, nil)
	ledger := NewLedger(0)
	s := outcomeSensor(&kstat, NewStore(10), ledger)
	s.sample()
	kstat = ring(0, 497, 500, nil)
	s.sample()
	got := ledger.Lookup("tank", stamps(0, 485, 498))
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

	if samples := samplesOf(store); samples[0].Txg != 5 {
		t.Fatalf("samples = %+v, want 2 evicted by 5", samples)
	}
	got := ledger.Lookup("tank", stamps(0, 1, 2, 5, 6))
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
	if samples := samplesOf(store); len(samples) != 1 || samples[0].Txg != 2 {
		t.Fatalf("samples = %+v, want the write at 2 still served", samples)
	}
}
