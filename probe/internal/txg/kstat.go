package txg

import (
	"strconv"
	"strings"
)

// committed is the txgs kstat state character for a fully synced txg. The ring
// also holds the currently open/quiescing/syncing txgs (O/Q/W/S); only a
// committed one has final ndirty/nwritten counters worth recording.
const committed = "C"

// row is one parsed line of the txgs kstat ring.
type row struct {
	Txg      uint64
	State    string
	Ndirty   uint64
	Nwritten uint64
}

// parseTxgs parses /proc/spl/kstat/zfs/<pool>/txgs. The file is a kstat dump:
//
//	39 0 0x01 ...                                            (kstat metadata)
//	txg      birth            state ndirty nread nwritten ... (column header)
//	3680300  6638833765080345 C     16384  0     16384    ... (one row per txg)
//
// Pure (no I/O), so it is unit-tested against captured output. Lines that don't
// look like a txg row are skipped; columns past nwritten are ignored.
func parseTxgs(data string) []row {
	var rows []row
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		txg, err := strconv.ParseUint(fields[0], 10, 64)
		if err != nil {
			continue // column header: fields[0] is the literal "txg"
		}
		// The kstat metadata line ("39 0 0x01 …") also parses as a uint in
		// fields[0]; a real row is distinguished by its single-letter state
		// column (B/O/Q/W/S/C), where metadata has "0x01".
		if !isStateChar(fields[2]) {
			continue
		}
		rows = append(rows, row{
			Txg:      txg,
			State:    fields[2],
			Ndirty:   parseUintOr(fields[3], 0),
			Nwritten: parseUintOr(fields[5], 0),
		})
	}
	return rows
}

// isStateChar reports whether s is a single uppercase letter, the shape of a
// txgs state column (B open-for-birth, O open, Q quiescing, W waiting, S
// syncing, C committed).
func isStateChar(s string) bool {
	return len(s) == 1 && s[0] >= 'A' && s[0] <= 'Z'
}

func parseUintOr(s string, fallback uint64) uint64 {
	n, err := strconv.ParseUint(s, 10, 64)
	if err != nil {
		return fallback
	}
	return n
}
