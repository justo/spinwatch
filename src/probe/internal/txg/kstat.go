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
	BirthNS  uint64
	State    string
	Ndirty   uint64
	Nwritten uint64
	Birth    uint64
	BirthMS  int64 // wall-clock birth, filled by the sensor when the clocks are readable
	// Complete is a row with exactly the header's columns and every needed one
	// parsed. Only a complete row may prove a txg idle, since a missing nwritten reads as 0.
	Complete bool
	// SyncStart and SyncEnd bound the txg's sync on the kstat's hrtime clock; zero when unknown.
	SyncStart, SyncEnd uint64
}

var requiredColumns = []string{"txg", "state", "ndirty", "nwritten"}

// In the captured ring, birth+otime is the next txg's birth: these phases chain from birth to the
// start of sync, and stime is the sync itself.
var syncPhases = []string{"otime", "qtime", "wtime"}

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
		columns     int
	)
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 0 {
			continue
		}
		if fields[0] == "txg" {
			columnIndex, columns = headerIndex(fields), len(fields)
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
		row := txgRow{
			Txg: txg, State: state, Ndirty: ndirty, Nwritten: nwritten, Birth: birth,
			Complete: len(fields) == columns && hasNdirty && hasNwritten && hasBirth && birth > 0,
		}
		if row.Complete {
			row.SyncStart, row.SyncEnd = syncWindow(fields, columnIndex, birth)
		}
		rows = append(rows, row)
	}
	return rows
}

func syncWindow(fields []string, columnIndex map[string]int, birth uint64) (start, end uint64) {
	start = birth
	for _, name := range syncPhases {
		phase, ok := uintColumn(fields, columnIndex, name)
		if !ok {
			return 0, 0
		}
		start += phase
	}
	stime, ok := uintColumn(fields, columnIndex, "stime")
	if !ok || stime == 0 {
		return 0, 0
	}
	return start, start + stime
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
