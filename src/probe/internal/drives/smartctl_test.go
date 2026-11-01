package drives

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

// --- parseDiskInfo (unexported) ---

func TestParseDiskInfo_ValidJSON(t *testing.T) {
	json := []byte(`{"model_name":"Samsung SSD 870","serial_number":"S6XYABCD1234"}`)
	got := parseDiskInfo("/dev/sda", json)
	if got.Device != "/dev/sda" {
		t.Errorf("Device: got %q, want /dev/sda", got.Device)
	}
	if got.Model != "Samsung SSD 870" {
		t.Errorf("Model: got %q", got.Model)
	}
	if got.Serial != "S6XYABCD1234" {
		t.Errorf("Serial: got %q", got.Serial)
	}
}

func TestParseDiskInfo_EmptyInput(t *testing.T) {
	got := parseDiskInfo("/dev/sdb", []byte{})
	if got.Device != "/dev/sdb" {
		t.Errorf("Device always set: got %q", got.Device)
	}
	if got.Model != "" || got.Serial != "" {
		t.Errorf("empty input: expected empty model/serial, got %+v", got)
	}
}

func TestParseDiskInfo_NilInput(t *testing.T) {
	got := parseDiskInfo("/dev/sdc", nil)
	if got.Device != "/dev/sdc" {
		t.Errorf("Device always set: got %q", got.Device)
	}
	if got.Model != "" || got.Serial != "" {
		t.Errorf("nil input: expected empty model/serial, got %+v", got)
	}
}

func TestParseDiskInfo_InvalidJSON(t *testing.T) {
	got := parseDiskInfo("/dev/sdd", []byte("not json at all {{{"))
	if got.Device != "/dev/sdd" {
		t.Errorf("Device always set: got %q", got.Device)
	}
	if got.Model != "" || got.Serial != "" {
		t.Errorf("invalid JSON: expected empty model/serial, got %+v", got)
	}
}

func TestParseDiskInfo_ModelOnly(t *testing.T) {
	json := []byte(`{"model_name":"WD Red 4TB"}`)
	got := parseDiskInfo("/dev/sda", json)
	if got.Model != "WD Red 4TB" {
		t.Errorf("Model: got %q", got.Model)
	}
	if got.Serial != "" {
		t.Errorf("Serial should be empty, got %q", got.Serial)
	}
}

func TestParseDiskInfo_SerialOnly(t *testing.T) {
	json := []byte(`{"serial_number":"ABC123456"}`)
	got := parseDiskInfo("/dev/sda", json)
	if got.Serial != "ABC123456" {
		t.Errorf("Serial: got %q", got.Serial)
	}
	if got.Model != "" {
		t.Errorf("Model should be empty, got %q", got.Model)
	}
}

func TestParseDiskInfo_DeviceAlwaysSet(t *testing.T) {
	// Device field is always set from the caller argument regardless of JSON.
	got := parseDiskInfo("/dev/nvme0n1", []byte(`{}`))
	if got.Device != "/dev/nvme0n1" {
		t.Errorf("Device: got %q, want /dev/nvme0n1", got.Device)
	}
}

// --- State (requires fake smartctl binary) ---

// makeFakeBinary writes a shell script that acts as a smartctl stub and prepends
// its directory to PATH. The script body receives the arguments and must emit JSON
// on stdout and exit with the given code.
func makeFakeBinary(t *testing.T, name, scriptBody string) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, name)
	content := "#!/bin/sh\n" + scriptBody
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatalf("write fake binary: %v", err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
}

// --- Inventory ---

func TestInventory_AlwaysReturnsNilError(t *testing.T) {
	// Inventory ignores exec errors and returns DiskInfo with at least Device set.
	makeFakeBinary(t, "smartctl", `exit 1`)
	info, err := Inventory("/dev/fakedev")
	if err != nil {
		t.Errorf("Inventory must not return error, got: %v", err)
	}
	if info.Device != "/dev/fakedev" {
		t.Errorf("Device: got %q, want /dev/fakedev", info.Device)
	}
}

func TestInventory_ParsesJSON(t *testing.T) {
	makeFakeBinary(t, "smartctl", `printf '{"model_name":"Test Drive","serial_number":"TEST001"}\n'; exit 0`)
	info, err := Inventory("/dev/sda")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if info.Model != "Test Drive" {
		t.Errorf("Model: got %q, want Test Drive", info.Model)
	}
	if info.Serial != "TEST001" {
		t.Errorf("Serial: got %q, want TEST001", info.Serial)
	}
}

func TestInventory_StandbyExit_NoError(t *testing.T) {
	// Exit code 2 (bit 1 set) = drive in SLEEP or STANDBY; --nocheck=standby
	// exits before issuing any ATA commands. Inventory must still return nil err.
	makeFakeBinary(t, "smartctl", `exit 2`)
	if _, err := Inventory("/dev/fakedev"); err != nil {
		t.Errorf("Inventory must not return error on standby exit, got: %v", err)
	}
}

func fakeSmartctlCapture(t *testing.T, name string, exitCode int) {
	t.Helper()
	fixture, err := filepath.Abs(filepath.Join("..", "..", "test", "hostsim", "testdata", "smartctl", name))
	if err != nil {
		t.Fatal(err)
	}
	makeFakeBinary(t, "smartctl", fmt.Sprintf("cat %q; exit %d", fixture, exitCode))
}

// --device=sat on a SCSI target (#356): the failed SAT read carries no identity.
func TestInventory_FailedSATReadHasNoIdentity(t *testing.T) {
	fakeSmartctlCapture(t, "info-sat-on-scsi-disk.json", 2)
	info, err := Inventory("/dev/sda")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if info.Serial != "" || info.Model != "" {
		t.Errorf("Inventory() = %+v, want no identity", info)
	}
}

func TestInventory_CapturedATA(t *testing.T) {
	fakeSmartctlCapture(t, "info-sat-on-ata-disk.json", 0)
	info, _ := Inventory("/dev/sdo")
	if info.Serial != "SATA0001" || info.Model != "QEMU HARDDISK" {
		t.Errorf("Inventory() = %+v, want the captured identity", info)
	}
}
