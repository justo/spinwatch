package procstat

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// StartTicks reads field 22 (starttime) of a /proc/<pid>/stat line. comm (field 2) may hold
// spaces and parentheses, so fields are counted from the last ')'.
func StartTicks(stat string) (uint64, error) {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 {
		return 0, errors.New("stat: no ')' after comm")
	}
	fields := strings.Fields(stat[end+1:]) // fields[0] is field 3 (state)
	const starttime = 22 - 3
	if len(fields) <= starttime {
		return 0, fmt.Errorf("stat: %d fields after comm, want > %d", len(fields), starttime)
	}
	return strconv.ParseUint(fields[starttime], 10, 64)
}
