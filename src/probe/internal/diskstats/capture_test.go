package diskstats

import (
	"os"
	"path/filepath"
	"testing"
)

// Field offsets are kernel ABI; what this fixture carries is the company a
// drive keeps — a phantom floppy, eight idle loop devices, partitions beside
// whole disks (#280).
func TestParseDiskstats_Captured(t *testing.T) {
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "diskstats", "proc-diskstats.txt"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	rows := parseDiskstats(string(body))
	byDevice := make(map[string]Row, len(rows))
	for _, row := range rows {
		byDevice[row.Device] = row
	}

	sda, found := byDevice["sda"]
	if !found {
		t.Fatal("sda missing")
	}
	// The whole line, so a silent off-by-one in the offsets cannot pass.
	want := Counters{ReadsCompleted: 394, SectorsRead: 19072, WritesCompleted: 663, SectorsWritten: 13496, IOTicks: 344}
	if sda.Counters != want {
		t.Errorf("sda = %+v, want %+v", sda.Counters, want)
	}
	if sda.Major != 8 || sda.Minor != 0 {
		t.Errorf("sda major/minor = %d/%d, want 8/0", sda.Major, sda.Minor)
	}

	// qemu's phantom floppy reports 11 completed reads from the boot-time
	// probe — so "has done IO" is a property of the line, not of a disk that
	// exists. Only devices that reached the sensor from the drive list are ever
	// read, and this is why that filter cannot be dropped.
	fd0, found := byDevice["fd0"]
	if !found || !fd0.Counters.Any() {
		t.Errorf("fd0 = %+v, found = %v — want parsed, with the boot probe's reads", fd0, found)
	}
	if loop0, found := byDevice["loop0"]; !found || loop0.Counters.Any() {
		t.Errorf("loop0 = %+v, found = %v — want parsed and idle", byDevice["loop0"], found)
	}
}
