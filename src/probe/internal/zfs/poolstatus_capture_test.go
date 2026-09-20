package zfs

import (
	"os"
	"path/filepath"
	"testing"
)

func readCapture(t *testing.T, name string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "zpool", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return string(body)
}

// The layout every string literal in this package guessed at: log, cache and
// spare sections, which no fixture in the tree had until the rig produced one.
func TestParsePoolStatus_CapturedRaidz2WithLogCacheSpare(t *testing.T) {
	got, ok := parsePoolStatus("pool1", readCapture(t, "status-LP-t-pool1.txt"))
	if !ok {
		t.Fatal("ok = false, want true")
	}
	if got.Health != "ONLINE" {
		t.Errorf("Health = %q, want ONLINE", got.Health)
	}

	// The cache device is here on purpose. It is indistinguishable from a data
	// member at this layer, and core drops it because blkid gives a cache
	// partition no LABEL, so it never becomes a pool membership.
	want := []string{
		"/dev/sda1", "/dev/sdb1", "/dev/sdc1", "/dev/sdd1",
		"/dev/sde1", "/dev/sdg1",
		"/dev/sdh1",
	}
	if len(got.Vdevs) != len(want) {
		t.Fatalf("got %d vdevs, want %d: %+v", len(got.Vdevs), len(want), got.Vdevs)
	}
	for i, device := range want {
		v := got.Vdevs[i]
		if v.Device != device {
			t.Errorf("vdev %d = %q, want %q", i, v.Device, device)
		}
		if v.State != "ONLINE" || v.Read != 0 || v.Write != 0 || v.Cksum != 0 {
			t.Errorf("vdev %q: %+v, want ONLINE with zero counters", device, v)
		}
		if v.Trim != "untrimmed" {
			t.Errorf("vdev %q: Trim = %q, want untrimmed", device, v.Trim)
		}
		if v.Note != "" {
			t.Errorf("vdev %q: Note = %q, want empty — the trim column is not a note (#288)", device, v.Note)
		}
	}
}

// `/dev/sdf1  AVAIL  (untrimmed)`: the spare carries the trim column too, with
// no counters between state and annotation.
func TestParsePoolStatus_CapturedSpareIsSkipped(t *testing.T) {
	got, _ := parsePoolStatus("pool1", readCapture(t, "status-LP-t-pool1.txt"))
	for _, v := range got.Vdevs {
		if v.Device == "/dev/sdf1" {
			t.Errorf("the AVAIL spare was counted as a member: %+v", v)
		}
	}
}

func TestParsePoolStatus_CapturedMirror(t *testing.T) {
	got, ok := parsePoolStatus("pool2", readCapture(t, "status-LP-t-pool2.txt"))
	if !ok {
		t.Fatal("ok = false, want true")
	}
	if len(got.Vdevs) != 2 {
		t.Fatalf("got %d vdevs, want 2: %+v", len(got.Vdevs), got.Vdevs)
	}
	if got.ErrorsText != "No known data errors" {
		t.Errorf("ErrorsText = %q", got.ErrorsText)
	}
}

// A fresh 25.10 install names it `boot-pool`; the CORE-era `freenas-boot` only
// survives an upgrade. placement.go compares against the monitored pool set
// rather than a hardcoded name, so this is a shape to keep, not a bug to fix.
func TestParsePoolStatus_CapturedBootPool(t *testing.T) {
	got, ok := parsePoolStatus("boot-pool", readCapture(t, "status-LP-t-boot-pool.txt"))
	if !ok {
		t.Fatal("ok = false, want true")
	}
	if len(got.Vdevs) != 1 || got.Vdevs[0].Device != "/dev/vda3" {
		t.Fatalf("vdevs = %+v, want one /dev/vda3", got.Vdevs)
	}
}
