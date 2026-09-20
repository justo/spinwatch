package txg

import (
	"os"
	"path/filepath"
	"testing"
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
