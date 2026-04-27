package discover

import (
	"os"
	"path/filepath"
	"testing"
)

func makeFakeSys(t *testing.T, drives map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, rota := range drives {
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

func TestRotationalOnly(t *testing.T) {
	root := makeFakeSys(t, map[string]string{
		"sda": "1", // HDD
		"sdb": "0", // SSD
		"sdc": "1", // HDD
		"sdd": "0", // NVMe
	})

	devices, err := rotationalDevices(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 2 {
		t.Fatalf("expected 2 rotational devices, got %d: %v", len(devices), devices)
	}
	// Results are sorted
	if devices[0] != "/dev/sda" || devices[1] != "/dev/sdc" {
		t.Errorf("unexpected devices: %v", devices)
	}
}

func TestAllSSD(t *testing.T) {
	root := makeFakeSys(t, map[string]string{
		"sda": "0",
		"sdb": "0",
	})
	devices, err := rotationalDevices(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 0 {
		t.Errorf("expected no devices, got %v", devices)
	}
}

func TestEmptySysBlock(t *testing.T) {
	root := t.TempDir()
	devices, err := rotationalDevices(root)
	if err != nil {
		t.Fatal(err)
	}
	if len(devices) != 0 {
		t.Errorf("expected no devices from empty dir, got %v", devices)
	}
}

func TestSorted(t *testing.T) {
	root := makeFakeSys(t, map[string]string{
		"sdf": "1",
		"sda": "1",
		"sdd": "1",
	})
	devices, err := rotationalDevices(root)
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i < len(devices); i++ {
		if devices[i-1] > devices[i] {
			t.Errorf("not sorted: %v", devices)
		}
	}
}
