package drives

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSgDeviceForSys(t *testing.T) {
	root := t.TempDir()
	sgDir := filepath.Join(root, "sda", "device", "scsi_generic")
	if err := os.MkdirAll(filepath.Join(sgDir, "sg2"), 0o755); err != nil {
		t.Fatal(err)
	}

	got, err := sgDeviceForSys("/dev/sda", root)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != "/dev/sg2" {
		t.Errorf("got %q, want /dev/sg2", got)
	}
}

func TestSgDeviceForSys_NoEntry(t *testing.T) {
	root := t.TempDir()
	// NVMe drives have no scsi_generic entry at all — EPC does not apply.
	if _, err := sgDeviceForSys("/dev/nvme0n1", root); err == nil {
		t.Error("expected an error when scsi_generic is absent")
	}
}

func TestSgDeviceForSys_EmptyDir(t *testing.T) {
	root := t.TempDir()
	sgDir := filepath.Join(root, "sda", "device", "scsi_generic")
	if err := os.MkdirAll(sgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := sgDeviceForSys("/dev/sda", root); err == nil {
		t.Error("expected an error when scsi_generic exists but is empty")
	}
}
