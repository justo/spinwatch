// Package diskstats samples per-device completed I/O from /proc/diskstats — the
// one sensor that observes the platter rather than the filesystem (#240).
// See the `internal/diskstats/` row in src/probe/CLAUDE.md.
package diskstats

import (
	"strconv"
	"strings"
)

// Counters are the per-device fields we read, in /proc/diskstats order. Merge,
// queue-time and in-flight figures are deliberately skipped: they describe
// scheduler behaviour, not whether the platter did work.
type Counters struct {
	ReadsCompleted  uint64 `json:"reads_completed"`
	SectorsRead     uint64 `json:"sectors_read"`
	WritesCompleted uint64 `json:"writes_completed"`
	SectorsWritten  uint64 `json:"sectors_written"`
	// Cumulative ms with I/O in progress — moves only when the device served a
	// request, which is what makes it a spin-up witness.
	IOTicks uint64 `json:"io_ticks"`
}

// Any returns whether the device completed any read or write.
func (c Counters) Any() bool {
	return c.ReadsCompleted > 0 || c.WritesCompleted > 0 || c.SectorsRead > 0 || c.SectorsWritten > 0
}

// Row is one /proc/diskstats line: a device and its counters.
type Row struct {
	Major  int
	Minor  int
	Device string
	Counters
}

// Stat field offsets after the leading major/minor/name, per
// Documentation/admin-guide/iostats.rst. Pre-4.18 kernels stop after the first
// 11; discard (4.18) and flush (5.5) extend the line without moving these.
const (
	fReadsCompleted  = 0
	fSectorsRead     = 2
	fWritesCompleted = 4
	fSectorsWritten  = 6
	fIOTicks         = 9
	minStatFields    = 11
)

// Fields are taken by fixed offset off a length check rather than an exact
// count, so a kernel adding columns cannot break the parse.
func parseDiskstats(data string) []Row {
	var rows []Row
	for _, line := range strings.Split(data, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3+minStatFields {
			continue
		}
		major, majorOK := atoi(fields[0])
		minor, minorOK := atoi(fields[1])
		if !majorOK || !minorOK {
			continue
		}
		stats := fields[3:]
		rows = append(rows, Row{
			Major:  major,
			Minor:  minor,
			Device: fields[2],
			Counters: Counters{
				ReadsCompleted:  u64(stats, fReadsCompleted),
				SectorsRead:     u64(stats, fSectorsRead),
				WritesCompleted: u64(stats, fWritesCompleted),
				SectorsWritten:  u64(stats, fSectorsWritten),
				IOTicks:         u64(stats, fIOTicks),
			},
		})
	}
	return rows
}

func atoi(s string) (int, bool) {
	n, err := strconv.Atoi(s)
	return n, err == nil
}

func u64(fields []string, i int) uint64 {
	if i >= len(fields) {
		return 0
	}
	n, err := strconv.ParseUint(fields[i], 10, 64)
	if err != nil {
		return 0
	}
	return n
}

// Delta is the work a device completed between two samples.
type Delta struct {
	Counters // inlined, so a delta is one flat object rather than a nested one
	// A counter that went backwards — a reboot, or a device name reused. Zeroed
	// rather than wrapped, since "cannot tell" must not read as a burst of I/O.
	Reset bool `json:"reset"`
}

func diff(before, after Counters) Delta {
	if after.ReadsCompleted < before.ReadsCompleted || after.WritesCompleted < before.WritesCompleted ||
		after.SectorsRead < before.SectorsRead || after.SectorsWritten < before.SectorsWritten {
		return Delta{Reset: true}
	}
	return Delta{Counters: Counters{
		ReadsCompleted:  after.ReadsCompleted - before.ReadsCompleted,
		SectorsRead:     after.SectorsRead - before.SectorsRead,
		WritesCompleted: after.WritesCompleted - before.WritesCompleted,
		SectorsWritten:  after.SectorsWritten - before.SectorsWritten,
		IOTicks:         saturatingSub(after.IOTicks, before.IOTicks),
	}}
}

func saturatingSub(a, b uint64) uint64 {
	if a < b {
		return 0
	}
	return a - b
}
