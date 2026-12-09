package txg

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// The header row and the `C` state were read from OpenZFS source, never from a
// real kstat (#280). headerIndex returning nil skips every row, so a header we
// misread is indistinguishable from a pool with no writes.
func TestParseTxgs_Captured(t *testing.T) {
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "txgs", "pool1.txt"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	rows := parseTxgs(string(body))
	if len(rows) != 11 {
		t.Fatalf("got %d rows, want 11", len(rows))
	}
	if rows[0].Txg != 480 || rows[0].State != "C" {
		t.Errorf("first row = %+v, want txg 480 in state C", rows[0])
	}
	// txg 484 is the only one in the capture that wrote anything — proof the
	// ndirty and nwritten columns are indexed off the right header names and
	// not merely present.
	var dirty []txgRow
	for _, row := range rows {
		if row.Ndirty > 0 {
			dirty = append(dirty, row)
		}
	}
	if len(dirty) != 1 || dirty[0].Txg != 484 || dirty[0].Nwritten != 1110016 {
		t.Fatalf("dirty rows = %+v, want only txg 484 with nwritten 1110016", dirty)
	}
}

// A snapshot's txgs write with ndirty 0 (#542); the idle ones around them write nothing.
func TestSensor_RecordsASnapshotsTxgs_Captured(t *testing.T) {
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "txgs", "pool2-snapshot.txt"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	store := NewStore(10)
	s := NewSensor(store, NewLedger(0), func() []string { return []string{"pool2"} }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.lastTxg["pool2"] = 172
	s.readFn = func(string) (string, error) { return string(body), nil }
	s.sample()

	got := store.Query("pool2", time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
	if len(got) != 2 || got[0].Txg != 176 || got[1].Txg != 175 || got[1].Ndirty != 0 || got[1].Nwritten != 696320 {
		t.Fatalf("samples = %+v, want txgs 176 and 175, ndirty 0", got)
	}
}
