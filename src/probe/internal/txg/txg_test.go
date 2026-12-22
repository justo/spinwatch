package txg

import (
	"io"
	"log/slog"
	"testing"
	"time"
)

// Captured-style txgs kstat: a metadata line, the column header, then rows in
// several states. Only committed (C) rows with nwritten > 0 are causes.
const sampleKstat = `39 0 0x01 -1 0 0 0
txg      birth                state ndirty       nread        nwritten     reads    writes
3680300  6638833765080345     C     0            0            0            0        0
3680301  6638838765002601     C     131072       0            262144       0        12
3680302  6638843765001234     C     65536        0            131072       0        6
3680303  6638848765009999     S     40960        0            0            0        0`

func TestParseTxgs(t *testing.T) {
	rows := parseTxgs(sampleKstat)
	if len(rows) != 4 {
		t.Fatalf("got %d rows, want 4 (metadata + header skipped): %+v", len(rows), rows)
	}
	// Spot-check the first dirty committed row.
	if rows[1].Txg != 3680301 || rows[1].State != "C" || rows[1].Ndirty != 131072 || rows[1].Nwritten != 262144 {
		t.Errorf("unexpected row[1]: %+v", rows[1])
	}
	// The syncing row is parsed but its state is not committed.
	if rows[3].State != "S" {
		t.Errorf("row[3] state = %q, want S", rows[3].State)
	}
}

func TestParseTxgs_SkipsMetadataAndHeader(t *testing.T) {
	// Neither the kstat id line nor the "txg birth state…" header should parse
	// as a data row.
	for _, r := range parseTxgs(sampleKstat) {
		if r.Txg < 3680300 {
			t.Errorf("metadata/header leaked through as row: %+v", r)
		}
	}
}

func TestStore_QueryWindowAndPool(t *testing.T) {
	s := NewStore(10)
	base := time.Unix(1000, 0)
	s.Add(Sample{Pool: "tank", Txg: 1, Ndirty: 4096, At: base})
	s.Add(Sample{Pool: "tank", Txg: 2, Ndirty: 4096, At: base.Add(5 * time.Second)})
	s.Add(Sample{Pool: "pool2", Txg: 9, Ndirty: 4096, At: base.Add(5 * time.Second)})

	if got := s.Query("tank", base.Add(-time.Second), base.Add(10*time.Second)); len(got) != 2 {
		t.Fatalf("tank in window: got %d, want 2", len(got))
	}
	if all := s.Query("", base, base.Add(10*time.Second)); len(all) != 3 {
		t.Errorf("all pools: got %d, want 3", len(all))
	}
	if none := s.Query("tank", base.Add(time.Hour), base.Add(2*time.Hour)); len(none) != 0 {
		t.Errorf("out of window: got %d, want 0", len(none))
	}
}

func TestSensor_RecordsOnlyCommittedTxgsThatWroteOnce(t *testing.T) {
	store := NewStore(10)
	s := NewSensor(store, NewLedger(0), func() []string { return []string{"tank"} },
		slog.New(slog.NewTextHandler(io.Discard, nil)))
	ring := `39 0 0x01 -1 0 0 0
txg      birth                state ndirty       nread        nwritten     reads    writes
3680299  6638828765080345     C     4096         0            8192         0        1`
	s.readFn = func(pool string) (string, error) { return ring, nil }
	window := func() []Sample {
		return store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
	}

	// The first read only marks where the ring stands: its rows predate the probe (#528).
	s.sample()
	if got := window(); len(got) != 0 {
		t.Fatalf("first sample: got %d, want 0 (historic txgs are not stamped now)", len(got))
	}

	// Later reads record the two committed txgs that wrote (3680301, 3680302).
	ring = sampleKstat
	s.sample()
	if got := window(); len(got) != 2 {
		t.Fatalf("second sample: got %d, want 2 committed txgs that wrote", len(got))
	}

	// Re-sampling the same ring records nothing new.
	s.sample()
	if got := window(); len(got) != 2 {
		t.Errorf("third sample: got %d, want still 2 (no duplicates)", len(got))
	}
}

func TestSensor_APoolImportedLaterRecordsItsFirstRead(t *testing.T) {
	store := NewStore(10)
	pools := []string{}
	s := NewSensor(store, NewLedger(0), func() []string { return pools }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.readFn = func(pool string) (string, error) { return sampleKstat, nil }

	pools = []string{"tank"}
	s.sample() // discovery landed: tank's ring is history
	pools = []string{"tank", "pool2"}
	s.sample() // pool2 imported since: its ring is new

	window := func(pool string) int {
		return len(store.Query(pool, time.Now().Add(-time.Minute), time.Now().Add(time.Minute)))
	}
	if window("tank") != 0 || window("pool2") != 2 {
		t.Fatalf("tank %d, pool2 %d; want 0 and 2", window("tank"), window("pool2"))
	}
}

func TestTXGBirthMovesFromRawToMonotonicAge(t *testing.T) {
	wall := time.UnixMilli(20_000)
	if got := birthMillis(wall, 9_000_000_000, 4_000_000_000, 1_000_000_000); got != 16_000 {
		t.Fatalf("birth wall time = %d", got)
	}
	if birthMillis(wall, 9, 10, 0) != 0 || birthMillis(wall, 9, 0, 0) != 0 || birthMillis(wall, 9, 5, -6) != 0 {
		t.Fatal("invalid birth appeared to be known")
	}
	ledger := NewLedger(0)
	ledger.Record("tank", []txgRow{{
		Txg: 41, State: committed, Complete: true, Birth: 5, BirthMS: 16_000, Nwritten: 64, SyncStart: 10, SyncEnd: 20,
	}}, wall, 0)
	if got := ledger.Lookup("tank", []SyncStamp{{Txg: 41, Mono: 15}}).Written; len(got) != 1 || got[0].BirthMS != 16_000 {
		t.Fatalf("outcome samples = %+v", got)
	}
}
