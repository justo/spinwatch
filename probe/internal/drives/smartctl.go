package drives

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"
)

// DiskInfo contains drive identity and, when the drive was active at query
// time, SMART attrs 9 (Power_On_Hours) and 193 (Load_Cycle_Count).
type DiskInfo struct {
	Device         string `json:"device,omitempty"`
	Model          string `json:"model"`
	Serial         string `json:"serial"`
	PowerOnHours   *int64 `json:"-"`
	LoadCycleCount *int64 `json:"-"`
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

type smartctlAttr struct {
	ID  int `json:"id"`
	Raw struct {
		Value int64 `json:"value"`
	} `json:"raw"`
}

type smartctlInventoryJSON struct {
	ModelName    string `json:"model_name"`
	SerialNumber string `json:"serial_number"`
	AtaSmartAttributes struct {
		Table []smartctlAttr `json:"table"`
	} `json:"ata_smart_attributes"`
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

	info := DiskInfo{
		Device: device,
		Model:  result.ModelName,
		Serial: result.SerialNumber,
	}
	for _, attr := range result.AtaSmartAttributes.Table {
		v := attr.Raw.Value
		switch attr.ID {
		case 9:
			info.PowerOnHours = &v
		case 193:
			info.LoadCycleCount = &v
		}
	}
	return info
}

// Inventory queries drive identity (model + serial) and, when the drive is
// active, SMART attrs 9 (Power_On_Hours) and 193 (Load_Cycle_Count).
//
// Called by handleDrives on every GET /drives poll (~30 s) for every managed
// drive, concurrently with stateFn, so the drive can be in any power state.
//
// --all replaces the previous --info (identity only) to capture the attribute
// table alongside model/serial in one invocation. This makes --nocheck=standby
// load-bearing: the original --nocheck=never --info was safe because IDENTIFY
// DEVICE (ATA opcode 0xEC) is answered from the drive's cached registers
// without spinning up the platters. SMART attribute reads (--all) are not —
// they require the drive to be spinning. Per the smartctl man page,
// --nocheck=standby "checks the device unless it is in SLEEP or STANDBY
// mode... if you want to prevent a disk from spinning up, this is probably
// what you want": smartctl issues ATA CHECK POWER MODE (opcode 0xE5) first;
// if the drive is asleep it exits immediately without issuing any further
// commands.
//
// PowerOnHours and LoadCycleCount are nil when the drive is asleep (early
// exit, no attribute table returned).
//
// Always returns nil error — callers get partial data on failure.
func Inventory(device string) (DiskInfo, error) {
	cmd := exec.Command("smartctl", "--json", "--device=sat", "--nocheck=standby", "--all", device)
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
