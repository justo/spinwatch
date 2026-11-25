package drives

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// makeFakeSysBlock creates a fake /sys/block tree under a temp dir.
// devices maps device name (e.g. "sda") to rotational value ("0" or "1").
func makeFakeSysBlock(t *testing.T, devices map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, rota := range devices {
		dir := filepath.Join(root, name, "queue")
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "rotational"), []byte(rota+"\n"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestIsRotationalSys_HDD_ReturnsTrue(t *testing.T) {
	root := makeFakeSysBlock(t, map[string]string{"sda": "1"})
	if !isRotationalSys("/dev/sda", root) {
		t.Error("sda rotational=1: expected true")
	}
}

func TestIsRotationalSys_SSD_ReturnsFalse(t *testing.T) {
	root := makeFakeSysBlock(t, map[string]string{"sdb": "0"})
	if isRotationalSys("/dev/sdb", root) {
		t.Error("sdb rotational=0: expected false")
	}
}

func TestIsRotationalSys_FileNotFound_ReturnsTrueFailOpen(t *testing.T) {
	// No entry at all — unreadable device → assume HDD.
	root := t.TempDir()
	if !isRotationalSys("/dev/sdc", root) {
		t.Error("missing rotational file: expected true (fail-open)")
	}
}

func TestIsRotationalSys_SysBlockMissing_ReturnsTrueFailOpen(t *testing.T) {
	if !isRotationalSys("/dev/sda", "/nonexistent/sys/block") {
		t.Error("missing sysBlock dir: expected true (fail-open)")
	}
}

func TestIsRotationalSys_TrailingNewline_Handled(t *testing.T) {
	// Kernel always writes "1\n" or "0\n"; TrimSpace must handle it.
	root := makeFakeSysBlock(t, map[string]string{"sda": "1"})
	if !isRotationalSys("/dev/sda", root) {
		t.Error("rotational=1\\n: expected true")
	}
	root2 := makeFakeSysBlock(t, map[string]string{"sdb": "0"})
	if isRotationalSys("/dev/sdb", root2) {
		t.Error("rotational=0\\n: expected false")
	}
}

func TestIsRotationalSys_UsesBasenameOnly(t *testing.T) {
	// Full device path /dev/sda → basename sda used for lookup.
	root := makeFakeSysBlock(t, map[string]string{"sda": "1"})
	if !isRotationalSys("/dev/sda", root) {
		t.Error("full path /dev/sda: expected true")
	}
}

func TestIsRotationalSys_PartitionReadsItsDisk(t *testing.T) {
	root := makeFakeSysBlock(t, map[string]string{"sdb": "0"})
	if isRotationalSys("/dev/sdb1", root) {
		t.Error("sdb1 on an SSD: expected false, as Rotational reads it")
	}
}

func TestMonitorablePools(t *testing.T) {
	pools := map[string]string{
		"/dev/sda": "tank", "/dev/sdb": "tank",
		"/dev/sdc": "mixed", "/dev/nvme0n1": "mixed",
		"/dev/nvme1n1": "apps",
	}
	ssd := map[string]bool{"/dev/sdb": true, "/dev/nvme0n1": true, "/dev/nvme1n1": true}
	got := MonitorablePools(pools, func(device string) bool { return !ssd[device] })
	want := map[string]bool{"tank": true, "mixed": true}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("MonitorablePools() = %v, want %v", got, want)
	}
}

func TestRotationalSys_NamesSSDsAndAdmitsUnknown(t *testing.T) {
	root := makeFakeSysBlock(t, map[string]string{"sda": "1", "sdb": "0"})
	cases := map[string][2]bool{"sda": {true, true}, "sdb": {false, true}, "sdz": {false, false}}
	for name, want := range cases {
		if r, k := rotationalSys(name, root); r != want[0] || k != want[1] {
			t.Errorf("%s = (%v, %v), want (%v, %v)", name, r, k, want[0], want[1])
		}
	}
}
