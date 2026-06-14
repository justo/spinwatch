package drives

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"
)

// DiskInfo contains drive identity (model + serial) read from smartctl.
type DiskInfo struct {
	Device string `json:"device,omitempty"`
	Model  string `json:"model"`
	Serial string `json:"serial"`
}

// StateFn is a function that queries a device's current power state.
type StateFn func(device string) (string, error)

// InventoryFn is a function that queries a device's identity.
type InventoryFn func(device string) (DiskInfo, error)

// StandbyFn is a function that forces a device into standby immediately.
type StandbyFn func(device string) error

type smartctlPowerMode struct {
	AtaValue int    `json:"ata_value"`
	Name     string `json:"name"`
}

type smartctlStateJSON struct {
	PowerMode *smartctlPowerMode `json:"power_mode"`
}

type smartctlInventoryJSON struct {
	ModelName    string `json:"model_name"`
	SerialNumber string `json:"serial_number"`
}

// State queries the drive's current power state without waking it.
//
// Detection strategy (in priority order):
//  1. power_mode.name from JSON — available on smartmontools >= 7.5.
//  2. Exit code bit 1 (FAILPOWER) — reliable on all smctl versions. Returns "STANDBY".
//  3. Exit code 0 with no power_mode field — drive is active. Returns "ACTIVE".
func State(device string) (string, error) {
	cmd := exec.Command("smartctl", "--json", "--nocheck=standby", "--device=sat", "--info", device)
	out, err := cmd.Output()

	exitCode := 0
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
			if exitCode & ^2 != 0 {
				return "", fmt.Errorf("smartctl exit %d: %w", exitCode, err)
			}
		} else {
			return "", err
		}
	}

	var result smartctlStateJSON
	if jsonErr := json.Unmarshal(out, &result); jsonErr == nil && result.PowerMode != nil && result.PowerMode.Name != "" {
		return result.PowerMode.Name, nil
	}

	if exitCode&2 != 0 {
		return "STANDBY", nil
	}
	return "ACTIVE", nil
}

func parseDiskInfo(device string, out []byte) DiskInfo {
	var result smartctlInventoryJSON
	json.Unmarshal(out, &result) //nolint:errcheck

	return DiskInfo{
		Device: device,
		Model:  result.ModelName,
		Serial: result.SerialNumber,
	}
}

// Inventory queries drive identity (model + serial) without reading SMART
// attrs. Called on every GET /drives poll (~30 s) per drive.
//
// --nocheck=standby is explicit: IDENTIFY DEVICE (ATA opcode 0xEC) is
// answered from the drive's cached registers without spinning up the platters,
// but we still want the early-exit guarantee so we never accidentally wake a
// sleeping drive if smartctl's behaviour changes.
//
// Always returns nil error — callers get partial data on failure.
func Inventory(device string) (DiskInfo, error) {
	cmd := exec.Command("smartctl", "--json", "--device=sat", "--nocheck=standby", "--info", device)
	out, err := cmd.Output()
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			if exitErr.ExitCode() & ^2 != 0 {
				slog.Debug("smartctl inventory non-zero exit", "device", device, "exit_code", exitErr.ExitCode())
			}
			// bit 1 = drive in standby; expected, no log needed
		} else {
			slog.Warn("smartctl inventory failed", "device", device, "err", err)
		}
	}
	return parseDiskInfo(device, out), nil
}

// Standby sends STANDBY IMMEDIATE to the drive via hdparm -y.
// Requires CAP_SYS_RAWIO. Intended for debug/test use only.
func Standby(device string) error {
	cmd := exec.Command("hdparm", "-y", device)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("hdparm -y %s: %w: %s", device, err, strings.TrimSpace(string(out)))
	}
	return nil
}
