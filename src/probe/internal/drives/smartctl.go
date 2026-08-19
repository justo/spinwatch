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

// Unreadable is the state reported when the drive is present but its power
// mode could not be determined (#204/#211/#212).
//
// It exists because every alternative is a lie. smartctl overloads exit bit 1
// to mean both "device is in a low-power mode" and "device open failed", so a
// drive that has fallen off the bus is indistinguishable by exit status from a
// healthy sleeping one — and reporting STANDBY made a dead drive render as the
// best-behaved on the dashboard. Reporting ACTIVE when no power mode came back
// is the same mistake pointing the other way, and dropping the drive from
// /drives is a third one: it raises drive_vanished ("check power and cabling")
// for hardware that is plugged in and answering.
//
// "I could not tell" is the only true answer, so it is the one reported.
const Unreadable = "UNREADABLE"

// State queries the drive's current power state without waking it.
//
// Resolution order, most authoritative first:
//
//  1. power_mode.name from JSON (smartmontools >= 7.5). Trusted whatever the
//     exit code says: smartctl only reports a power mode for a device it
//     actually opened and read.
//  2. Exit bit 1, JSON parsed, no error-severity message → genuinely STANDBY.
//     This is the common case on every spun-down drive.
//  3. Anything else → Unreadable.
//
// Case 3 covers a failed open, an unparseable response, a timed-out query, and
// a drive that simply did not report a power mode. Those have different causes
// but one honest answer.
//
// An error is returned only when smartctl could not be run at all — a build or
// deployment fault affecting every drive, not a property of this one.
func State(device string) (string, error) {
	out, exitCode, err := hostcmd.SmartctlInfo(device)
	if err != nil {
		// A timed-out read means the drive stopped responding, not that it is gone: it is still in
		// the device list and still physically present. Report what we know.
		if errors.Is(err, hostcmd.ErrHostTimeout) {
			return Unreadable, nil
		}
		return "", err
	}

	var result smartctlStateJSON
	jsonErr := json.Unmarshal(out, &result)
	if jsonErr == nil && result.PowerMode != nil && result.PowerMode.Name != "" {
		return result.PowerMode.Name, nil
	}

	// Exit bit 1 alone, with well-formed output and no error logged, is the
	// standby early-exit. An error-severity message means the open failed, and
	// unparseable output means smartctl never got far enough to say anything —
	// a real standby still emits valid JSON.
	if exitCode&2 != 0 && jsonErr == nil && !result.hasError() {
		return "STANDBY", nil
	}
	return Unreadable, nil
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
