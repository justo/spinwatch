package drives

import (
	"os"
	"os/exec"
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

func TestParseDiskInfo_WithSmartAttrs(t *testing.T) {
	json := []byte(`{"model_name":"Test Drive","serial_number":"SN123","ata_smart_attributes":{"table":[{"id":9,"raw":{"value":12345}},{"id":193,"raw":{"value":678}}]}}`)
	got := parseDiskInfo("/dev/sda", json)
	if got.PowerOnHours == nil || *got.PowerOnHours != 12345 {
		t.Errorf("PowerOnHours: got %v, want 12345", got.PowerOnHours)
	}
	if got.LoadCycleCount == nil || *got.LoadCycleCount != 678 {
		t.Errorf("LoadCycleCount: got %v, want 678", got.LoadCycleCount)
	}
}

func TestParseDiskInfo_NoAttrTable_NilAttrs(t *testing.T) {
	json := []byte(`{"model_name":"Test Drive","serial_number":"SN123"}`)
	got := parseDiskInfo("/dev/sda", json)
	if got.PowerOnHours != nil {
		t.Errorf("PowerOnHours: expected nil, got %v", *got.PowerOnHours)
	}
	if got.LoadCycleCount != nil {
		t.Errorf("LoadCycleCount: expected nil, got %v", *got.LoadCycleCount)
	}
}

func TestParseDiskInfo_OnlyAttr9_LoadCycleCountNil(t *testing.T) {
	json := []byte(`{"ata_smart_attributes":{"table":[{"id":9,"raw":{"value":99}}]}}`)
	got := parseDiskInfo("/dev/sda", json)
	if got.PowerOnHours == nil || *got.PowerOnHours != 99 {
		t.Errorf("PowerOnHours: got %v, want 99", got.PowerOnHours)
	}
	if got.LoadCycleCount != nil {
		t.Errorf("LoadCycleCount: expected nil when attr 193 absent, got %v", *got.LoadCycleCount)
	}
}

func TestParseDiskInfo_OnlyAttr193_PowerOnHoursNil(t *testing.T) {
	json := []byte(`{"ata_smart_attributes":{"table":[{"id":193,"raw":{"value":42}}]}}`)
	got := parseDiskInfo("/dev/sda", json)
	if got.LoadCycleCount == nil || *got.LoadCycleCount != 42 {
		t.Errorf("LoadCycleCount: got %v, want 42", got.LoadCycleCount)
	}
	if got.PowerOnHours != nil {
		t.Errorf("PowerOnHours: expected nil when attr 9 absent, got %v", *got.PowerOnHours)
	}
}

func TestParseDiskInfo_IrrelevantAttrs_NilAttrs(t *testing.T) {
	// Attr table present but doesn't contain IDs 9 or 193.
	json := []byte(`{"ata_smart_attributes":{"table":[{"id":5,"raw":{"value":0}},{"id":197,"raw":{"value":0}}]}}`)
	got := parseDiskInfo("/dev/sda", json)
	if got.PowerOnHours != nil || got.LoadCycleCount != nil {
		t.Errorf("unexpected non-nil attrs: poh=%v lcc=%v", got.PowerOnHours, got.LoadCycleCount)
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

func TestState_PowerModeFromJSON(t *testing.T) {
	// smartctl exits 0 and returns JSON with power_mode.
	makeFakeBinary(t, "smartctl", `printf '{"power_mode":{"ata_value":0,"name":"ACTIVE"}}\n'; exit 0`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != "ACTIVE" {
		t.Errorf("State() = %q, want ACTIVE", state)
	}
}

func TestState_StandbyFromJSON(t *testing.T) {
	// smartctl exits 2 (FAILPOWER) but also provides JSON — JSON takes priority.
	makeFakeBinary(t, "smartctl", `printf '{"power_mode":{"ata_value":2,"name":"STANDBY"}}\n'; exit 2`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != "STANDBY" {
		t.Errorf("State() = %q, want STANDBY", state)
	}
}

func TestState_ExitCode2WithoutJSON_ReturnsStandby(t *testing.T) {
	// Exit code 2 (bit 1 set) with no valid JSON → fallback to STANDBY.
	makeFakeBinary(t, "smartctl", `printf 'not json\n'; exit 2`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error for exit 2: %v", err)
	}
	if state != "STANDBY" {
		t.Errorf("State() = %q, want STANDBY", state)
	}
}

func TestState_ExitCode0WithoutJSON_ReturnsActive(t *testing.T) {
	// Exit code 0 with no power_mode in JSON → ACTIVE.
	makeFakeBinary(t, "smartctl", `printf '{"some_other_field":true}\n'; exit 0`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != "ACTIVE" {
		t.Errorf("State() = %q, want ACTIVE", state)
	}
}

func TestState_ExitCode0WithEmptyOutput_ReturnsActive(t *testing.T) {
	makeFakeBinary(t, "smartctl", `exit 0`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != "ACTIVE" {
		t.Errorf("State() = %q, want ACTIVE", state)
	}
}

func TestState_InvalidExitCode_ReturnsError(t *testing.T) {
	// Exit code 4 has bit 2 set (not bit 1), indicating a real error.
	makeFakeBinary(t, "smartctl", `exit 4`)
	_, err := State("/dev/fake")
	if err == nil {
		t.Error("exit code 4: expected error, got nil")
	}
}

func TestState_NotFound_ReturnsError(t *testing.T) {
	// If smartctl is not on PATH, State must return an error.
	if _, err := exec.LookPath("smartctl"); err == nil {
		// Real smartctl is on PATH; we can't easily hide it without a clean env.
		t.Skip("real smartctl on PATH; cannot test missing-binary path")
	}
	_, err := State("/dev/fake")
	if err == nil {
		t.Error("missing smartctl: expected error, got nil")
	}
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

func TestInventory_ActiveDrive_ParsesSmartAttrs(t *testing.T) {
	// Inventory uses --info and does not return SMART attrs.
	makeFakeBinary(t, "smartctl",
		`printf '{"model_name":"Drive X","serial_number":"SN999"}\n'; exit 0`)
	info, err := Inventory("/dev/sda")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if info.PowerOnHours != nil {
		t.Errorf("PowerOnHours: expected nil, got %v", *info.PowerOnHours)
	}
	if info.LoadCycleCount != nil {
		t.Errorf("LoadCycleCount: expected nil, got %v", *info.LoadCycleCount)
	}
}

func TestInventory_StandbyExit_ReturnsNilAttrs(t *testing.T) {
	// Exit code 2 (bit 1 set) = drive in SLEEP or STANDBY; --nocheck=standby
	// exits before issuing any ATA commands, so no attr table is returned.
	makeFakeBinary(t, "smartctl", `exit 2`)
	info, err := Inventory("/dev/fakedev")
	if err != nil {
		t.Errorf("Inventory must not return error on standby exit, got: %v", err)
	}
	if info.PowerOnHours != nil {
		t.Errorf("PowerOnHours: expected nil for standby exit, got %v", *info.PowerOnHours)
	}
	if info.LoadCycleCount != nil {
		t.Errorf("LoadCycleCount: expected nil for standby exit, got %v", *info.LoadCycleCount)
	}
}

// --- ReadAttrs ---

func TestReadAttrs_ActiveDrive_ParsesSmartAttrs(t *testing.T) {
	makeFakeBinary(t, "smartctl",
		`printf '{"model_name":"Drive X","serial_number":"SN999","ata_smart_attributes":{"table":[{"id":9,"raw":{"value":5000}},{"id":193,"raw":{"value":250}}]}}\n'; exit 0`)
	info, err := ReadAttrs("/dev/sda")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if info.PowerOnHours == nil || *info.PowerOnHours != 5000 {
		t.Errorf("PowerOnHours: got %v, want 5000", info.PowerOnHours)
	}
	if info.LoadCycleCount == nil || *info.LoadCycleCount != 250 {
		t.Errorf("LoadCycleCount: got %v, want 250", info.LoadCycleCount)
	}
}

func TestReadAttrs_StandbyExit_ReturnsNilAttrs(t *testing.T) {
	// Exit code 2 (bit 1 set) = drive in SLEEP or STANDBY; --nocheck=standby
	// exits before issuing any ATA commands, so no attr table is returned.
	makeFakeBinary(t, "smartctl", `exit 2`)
	info, err := ReadAttrs("/dev/fakedev")
	if err != nil {
		t.Errorf("ReadAttrs must not return error on standby exit, got: %v", err)
	}
	if info.PowerOnHours != nil {
		t.Errorf("PowerOnHours: expected nil for standby exit, got %v", *info.PowerOnHours)
	}
	if info.LoadCycleCount != nil {
		t.Errorf("LoadCycleCount: expected nil for standby exit, got %v", *info.LoadCycleCount)
	}
}
