package drives

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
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

// smartctlMessage is one entry from smartctl's `smartctl.messages` array. The
// severity is what separates "device is asleep" from "device could not be
// opened" — both exit with bit 1 set. See State.
type smartctlMessage struct {
	String   string `json:"string"`
	Severity string `json:"severity"`
}

type smartctlStateJSON struct {
	PowerMode *smartctlPowerMode `json:"power_mode"`
	Smartctl  struct {
		Messages []smartctlMessage `json:"messages"`
	} `json:"smartctl"`
}

// hasError reports whether smartctl logged an error-severity message, which is
// how a failed device open announces itself in JSON output.
func (r smartctlStateJSON) hasError() bool {
	for _, m := range r.Smartctl.Messages {
		if strings.EqualFold(m.Severity, "error") {
			return true
		}
	}
	return false
}

type smartctlInventoryJSON struct {
	ModelName    string `json:"model_name"`
	SerialNumber string `json:"serial_number"`
}

// ErrDeviceUnreachable means smartctl could not open the device at all — the
// node is gone, the link dropped, or the drive stopped answering IDENTIFY.
//
// This is deliberately NOT a power state. smartctl overloads exit bit 1 to mean
// both "device is in a low-power mode" and "device open failed / did not return
// an IDENTIFY DEVICE structure", so a drive that has fallen off the bus exits
// with exactly 2 — indistinguishable, by exit status alone, from a healthy
// sleeping drive. Reporting that as STANDBY made a dead drive render as the
// best-behaved one on the dashboard (#211).
var ErrDeviceUnreachable = errors.New("smartctl could not open device")

// State queries the drive's current power state without waking it.
//
// Detection strategy (in priority order):
//  1. power_mode.name from JSON — available on smartmontools >= 7.5, and
//     unambiguous: smartctl only reports a power mode for a device it opened.
//  2. An error-severity message in smartctl.messages — the device could not be
//     opened. Returns ErrDeviceUnreachable, never a state.
//  3. Exit code bit 1 (FAILPOWER) with no error message — genuinely in standby.
//  4. Exit code 0 with no power_mode field — drive is active. Returns "ACTIVE".
//
// Unparseable output alongside exit bit 1 is treated as unreachable rather than
// standby: a real standby early-exit still emits well-formed JSON, so silence
// there means smartctl never got far enough to say anything.
func State(device string) (string, error) {
	out, exitCode, err := hostcmd.SmartctlInfo(device)
	if err != nil {
		return "", err
	}
	if exitCode & ^2 != 0 {
		return "", fmt.Errorf("smartctl exit %d", exitCode)
	}

	var result smartctlStateJSON
	jsonErr := json.Unmarshal(out, &result)
	if jsonErr == nil && result.PowerMode != nil && result.PowerMode.Name != "" {
		return result.PowerMode.Name, nil
	}

	if exitCode&2 != 0 {
		if jsonErr != nil {
			return "", fmt.Errorf("%w: %s (unparseable smartctl output)", ErrDeviceUnreachable, device)
		}
		if result.hasError() {
			return "", fmt.Errorf("%w: %s", ErrDeviceUnreachable, device)
		}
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
	out, exitCode, err := hostcmd.SmartctlInfo(device)
	if err != nil {
		slog.Warn("smartctl inventory failed", "device", device, "err", err)
	} else if exitCode & ^2 != 0 {
		slog.Debug("smartctl inventory non-zero exit", "device", device, "exit_code", exitCode)
	}
	// exitCode == 2 means the drive is in standby; expected, no log needed.
	return parseDiskInfo(device, out), nil
}

// Standby sends STANDBY IMMEDIATE to the drive via hdparm -y.
// Requires CAP_SYS_RAWIO. Intended for debug/test use only.
func Standby(device string) error {
	if out, err := hostcmd.HdparmStandby(device); err != nil {
		return fmt.Errorf("hdparm -y %s: %w: %s", device, err, strings.TrimSpace(string(out)))
	}
	return nil
}
