package txg

import (
	"strconv"
	"strings"
)

// committed is the txgs kstat state value for a fully synced txg. The ring also
// holds the currently open/quiescing/syncing txgs (O/Q/W/S); only a committed
// one has final ndirty/nwritten counters worth recording.
const committed = "C"

// row is one parsed line of the txgs kstat ring.
type row struct {
	Txg      uint64
	State    string
	Ndirty   uint64
	Nwritten uint64
}

// requiredCols are the txgs columns parseTxgs reads. If any is missing from the
// header, the format isn't one we understand and we record nothing rather than
// guess at positions.
var requiredCols = []string{"txg", "state", "ndirty", "nwritten"}

// parseTxgs parses /proc/spl/kstat/zfs/<pool>/txgs. The file is a kstat dump:
//
//	39 0 0x01 ...                                            (kstat metadata)
//	txg      birth            state ndirty nread nwritten ... (column header)
//	3680300  6638833765080345 C     16384  0     16384    ... (one row per txg)
//
// Rather than hardcode column positions, we read the self-describing header row
// and map column name → index, then pull each field by name. This keeps the
// parser correct if OpenZFS ever adds, removes, or reorders columns (the layout
// has been stable for years, but the header makes version sniffing unnecessary).
// Pure (no I/O), so it is unit-tested against captured output. Everything before
// the header (the kstat metadata line) and any short/garbled line is skipped.
func parseTxgs(data string) []row {
	var (
		rows []row
		col  map[string]int // populated once the header row is seen
	)
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		// The header is the row whose first field is the literal "txg". Use it to
		// build the name→index map; lines before it (kstat metadata) are skipped
		// because col is still nil.
		if fields[0] == "txg" {
			col = headerIndex(fields)
			continue
		}
		if col == nil {
			continue
		}
		txg, ok := uintCol(fields, col, "txg")
		if !ok {
			continue
		}
		state, ok := strCol(fields, col, "state")
		if !ok {
			continue
		}
		ndirty, _ := uintCol(fields, col, "ndirty")
		nwritten, _ := uintCol(fields, col, "nwritten")
		rows = append(rows, row{Txg: txg, State: state, Ndirty: ndirty, Nwritten: nwritten})
	}
	return rows
}

// headerIndex maps each required column name to its position in the header, or
// returns nil if any required column is absent.
func headerIndex(header []string) map[string]int {
	pos := make(map[string]int, len(header))
	for i, name := range header {
		pos[name] = i
	}
	for _, name := range requiredCols {
		if _, ok := pos[name]; !ok {
			return nil
		}
	}
	return pos
}

func strCol(fields []string, col map[string]int, name string) (string, bool) {
	i, ok := col[name]
	if !ok || i >= len(fields) {
		return "", false
	}
	return fields[i], true
}

func uintCol(fields []string, col map[string]int, name string) (uint64, bool) {
	s, ok := strCol(fields, col, name)
	if !ok {
		return 0, false
	}
	n, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		return 0, false
	}
	return n, true
}
