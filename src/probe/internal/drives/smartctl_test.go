package drives

import (
	"fmt"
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

func TestState_ExitCode2WithoutJSON_IsUnreadable(t *testing.T) {
	// Exit bit 1 with unparseable output. A genuine standby early-exit still
	// emits well-formed JSON, so silence here means smartctl never got far
	// enough to open the device — not that the drive is asleep (#211).
	makeFakeBinary(t, "smartctl", `printf 'not json\n'; exit 2`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != Unreadable {
		t.Errorf("State() = %q, want %q", state, Unreadable)
	}
}

func TestState_ExitCode2WithOpenFailure_IsUnreadable(t *testing.T) {
	// The real shape of a drive that dropped off the bus: smartctl exits 2 —
	// the same code a sleeping drive produces — but logs an error-severity
	// message. Reporting this as STANDBY made a dead drive look healthy (#211).
	makeFakeBinary(t, "smartctl", `printf '{"smartctl":{"exit_status":2,"messages":[{"string":"Smartctl open device: /dev/fake failed: No such device","severity":"error"}]}}\n'; exit 2`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state == "STANDBY" {
		t.Fatal("a drive that could not be opened must never report as STANDBY")
	}
	if state != Unreadable {
		t.Errorf("State() = %q, want %q", state, Unreadable)
	}
}

// #204: exit 0 with no power_mode meant "ACTIVE" — a guess presented as an
// observation, and indistinguishable in the UI from a drive positively seen
// spinning. smartmontools below 7.5 takes this path on every poll.
func TestState_ExitCode0WithoutPowerMode_IsUnreadable(t *testing.T) {
	makeFakeBinary(t, "smartctl", `printf '{"some_other_field":true}\n'; exit 0`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state == "ACTIVE" {
		t.Fatal("a drive whose power mode was not reported must not be claimed ACTIVE")
	}
	if state != Unreadable {
		t.Errorf("State() = %q, want %q", state, Unreadable)
	}
}

// A power mode that was actually read is authoritative even when smartctl sets
// other exit bits (a failed SMART command elsewhere in the same invocation
// must not discard a reading we genuinely got).
func TestState_PowerModeWinsOverOtherExitBits(t *testing.T) {
	makeFakeBinary(t, "smartctl", `printf '{"power_mode":{"ata_value":0,"name":"IDLE_B"}}\n'; exit 4`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != "IDLE_B" {
		t.Errorf("State() = %q, want IDLE_B", state)
	}
}

func TestState_ExitCode2GenuineStandby_ReturnsStandby(t *testing.T) {
	// Same exit code, but smartctl only logged an informational message: the
	// device opened fine and is in a low-power mode. This must still work —
	// it is the common case on every spun-down drive.
	makeFakeBinary(t, "smartctl", `printf '{"smartctl":{"exit_status":2,"messages":[{"string":"Device is in STANDBY mode, exit(2)","severity":"information"}]}}\n'; exit 2`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error for genuine standby: %v", err)
	}
	if state != "STANDBY" {
		t.Errorf("State() = %q, want STANDBY", state)
	}
}

func TestState_ExitCode0WithEmptyOutput_IsUnreadable(t *testing.T) {
	// smartctl said nothing at all. There is no reading here to report.
	makeFakeBinary(t, "smartctl", `exit 0`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != Unreadable {
		t.Errorf("State() = %q, want %q", state, Unreadable)
	}
}

func TestState_InvalidExitCode_IsUnreadable(t *testing.T) {
	// Exit bit 2 (a failed SMART/ATA command) with nothing else to go on. The
	// drive answered badly rather than not at all, but we still learned no
	// power mode — so it is unreadable, not an error and not a guess.
	makeFakeBinary(t, "smartctl", `exit 4`)
	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != Unreadable {
		t.Errorf("State() = %q, want %q", state, Unreadable)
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

func TestInventory_StandbyExit_NoError(t *testing.T) {
	// Exit code 2 (bit 1 set) = drive in SLEEP or STANDBY; --nocheck=standby
	// exits before issuing any ATA commands. Inventory must still return nil err.
	makeFakeBinary(t, "smartctl", `exit 2`)
	if _, err := Inventory("/dev/fakedev"); err != nil {
		t.Errorf("Inventory must not return error on standby exit, got: %v", err)
	}
}

// The #212 ↔ #204 junction: a drive stuck in kernel retries runs past the
// command time limit. It is still in the device list and still physically present, so the
// honest report is "could not read", not an error that drops it from /drives
// and raises drive_vanished ("check power and cabling") for hardware that is
// plugged in.
func TestState_Timeout_IsUnreadableNotAnError(t *testing.T) {
	makeFakeBinary(t, "smartctl", `sleep 10`)
	restore := shortenSmartctlTimeout(t)
	defer restore()

	state, err := State("/dev/fake")
	if err != nil {
		t.Fatalf("a timed-out read must not surface as an error: %v", err)
	}
	if state != Unreadable {
		t.Errorf("State() = %q, want %q", state, Unreadable)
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

// --device=sat on a SCSI target (#356): CHECK POWER MODE fails, and smartctl
// reports ata_value -1 named SLEEP, exit 2. That drive is not asleep.
func TestState_FailedPowerCheckIsUnreadableNotSleep(t *testing.T) {
	fakeSmartctlCapture(t, "info-sat-on-scsi-disk.json", 2)
	state, err := State("/dev/sda")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != Unreadable {
		t.Errorf("State() = %q, want %q", state, Unreadable)
	}
}

func TestState_CapturedATAReadsItsPowerMode(t *testing.T) {
	fakeSmartctlCapture(t, "info-sat-on-ata-disk.json", 0)
	state, err := State("/dev/sdo")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if state != "ACTIVE or IDLE" {
		t.Errorf("State() = %q, want %q", state, "ACTIVE or IDLE")
	}
	info, _ := Inventory("/dev/sdo")
	if info.Serial != "SATA0001" || info.Model != "QEMU HARDDISK" {
		t.Errorf("Inventory() = %+v, want the captured identity", info)
	}
}
