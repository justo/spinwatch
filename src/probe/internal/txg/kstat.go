package txg

import (
	"strconv"
	"strings"
)

// committed is the txgs kstat state for a fully synced txg. The ring also holds
// the currently open/quiescing/syncing txgs (O/Q/W/S); only a committed one has
// final ndirty/nwritten counters worth recording.
const committed = "C"

type txgRow struct {
	Txg      uint64
	State    string
	Ndirty   uint64
	Nwritten uint64
	Birth    uint64
	// Complete is every column parsed. Only a complete row may prove a txg idle,
	// since a missing nwritten reads as 0.
	Complete bool
}

var requiredColumns = []string{"txg", "state", "ndirty", "nwritten"}

// parseTxgs parses /proc/spl/kstat/zfs/<pool>/txgs, a kstat dump:
//
//	39 0 0x01 ...                                            (kstat metadata)
//	txg      birth            state ndirty nread nwritten ... (column header)
//	3680300  6638833765080345 C     16384  0     16384    ... (one row per txg)
//
// Fields are pulled by name off the self-describing header rather than by
// hardcoded position, so the parser survives OpenZFS adding, removing or
// reordering columns without version sniffing. Everything before the header and
// any short or garbled line is skipped.
//
// Header and the `C` state are pinned against a real kstat
// (test/hostsim/testdata/txgs). headerIndex returning nil skips every row, so a
// format we misread looks exactly like a pool with no writes.
func parseTxgs(data string) []txgRow {
	var (
		rows        []txgRow
		columnIndex map[string]int
	)
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if fields[0] == "txg" {
			columnIndex = headerIndex(fields)
			continue
		}
		if columnIndex == nil {
			continue // still in the kstat metadata above the header
		}
		txg, isNumeric := uintColumn(fields, columnIndex, "txg")
		if !isNumeric {
			continue
		}
		state, present := stringColumn(fields, columnIndex, "state")
		if !present {
			continue
		}
		ndirty, hasNdirty := uintColumn(fields, columnIndex, "ndirty")
		nwritten, hasNwritten := uintColumn(fields, columnIndex, "nwritten")
		birth, hasBirth := uintColumn(fields, columnIndex, "birth")
		rows = append(rows, txgRow{
			Txg: txg, State: state, Ndirty: ndirty, Nwritten: nwritten, Birth: birth,
			Complete: hasNdirty && hasNwritten && hasBirth && birth > 0,
		})
	}
	return rows
}

// headerIndex returns nil when a required column is absent: a format we do not
// understand, where recording nothing beats guessing at positions.
func headerIndex(header []string) map[string]int {
	index := make(map[string]int, len(header))
	for position, name := range header {
		index[name] = position
	}
	for _, name := range requiredColumns {
		if _, found := index[name]; !found {
			return nil
		}
	}
	return index
}

func stringColumn(fields []string, columnIndex map[string]int, name string) (string, bool) {
	position, known := columnIndex[name]
	if !known || position >= len(fields) {
		return "", false
	}
	return fields[position], true
}

func uintColumn(fields []string, columnIndex map[string]int, name string) (uint64, bool) {
	raw, present := stringColumn(fields, columnIndex, name)
	if !present {
		return 0, false
	}
	value, err := strconv.ParseUint(raw, 10, 64)
	if err != nil {
		return 0, false
	}
	return value, true
}
