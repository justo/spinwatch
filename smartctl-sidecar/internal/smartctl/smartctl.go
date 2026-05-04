// Package smartctl wraps the smartctl binary for drive state and identity queries.
package smartctl

import (
	"encoding/json"
	"fmt"
	"os/exec"
	"strings"
)

// DiskInfo contains drive identity from smartctl -i.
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

// smartctlPowerMode is the power_mode JSON structure added in smartmontools 7.5.
type smartctlPowerMode struct {
	AtaValue int    `json:"ata_value"`
	Name     string `json:"name"`
}

type smartctlStateJSON struct {
	PowerMode *smartctlPowerMode `json:"power_mode"`
}

type smartctlIdentity struct {
	ModelName    string `json:"model_name"`
	SerialNumber string `json:"serial_number"`
}

// State queries the drive's current power state without waking it.
//
// Detection strategy (in priority order):
//  1. power_mode.name from JSON — available on smartmontools >= 7.5.
//  2. Exit code bit 1 (FAILPOWER) — reliable on all smctl versions. Returns "STANDBY".
//  3. Exit code 0 with no power_mode field — drive is active. Returns "ACTIVE".
//
// Safe: -n standby causes smctl to exit before issuing any command that would wake
// a sleeping drive. No spinup occurs.
func State(device string) (string, error) {
	cmd := exec.Command("smartctl", "-j", "-n", "standby", "-d", "sat", "-i", device)
	out, err := cmd.Output()

	exitCode := 0
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
			// Bit 1 (0x02) = FAILPOWER = drive in low-power mode — expected, not an error.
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

// Parse extracts DiskInfo from the JSON output of `smartctl -j -i`.
// Takes device + raw JSON bytes. Exported for tests.
func Parse(device string, out []byte) DiskInfo {
	var result smartctlIdentity
	json.Unmarshal(out, &result) //nolint:errcheck
	return DiskInfo{
		Device: device,
		Model:  result.ModelName,
		Serial: result.SerialNumber,
	}
}

// Inventory queries drive identity (model + serial). Uses -n never so it will
// not wake the drive and will always return data.
func Inventory(device string) (DiskInfo, error) {
	cmd := exec.Command("smartctl", "-j", "-d", "sat", "-n", "never", "-i", device)
	out, _ := cmd.Output()
	return Parse(device, out), nil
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

// normalizePowerMode canonicalises power_mode.name strings from smartmontools.
func normalizePowerMode(raw string) string {
	up := strings.ToUpper(strings.TrimSpace(raw))
	if up == "ACTIVE OR IDLE" {
		return "ACTIVE"
	}
	return strings.TrimSpace(raw)
}

// ensure normalizePowerMode is used — it is intentionally kept for parity with
// the daemon's poller logic and may be used by future state normalisation code.
var _ = normalizePowerMode
