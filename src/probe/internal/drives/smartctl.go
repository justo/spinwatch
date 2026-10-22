package drives

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

type DiskInfo struct {
	Device string `json:"device,omitempty"`
	Model  string `json:"model"`
	Serial string `json:"serial"`
}

type (
	StateFn     func(device string) (string, error)
	InventoryFn func(device string) (DiskInfo, error)
	StandbyFn   func(device string) error
)

type smartctlPowerMode struct {
	AtaValue int    `json:"ata_value"`
	Name     string `json:"name"`
}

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

// A failed device open announces itself as an error-severity message; that
// severity is the only thing separating it from "device is asleep", since both
// exit with bit 1 set. See State.
func (r smartctlStateJSON) loggedError() bool {
	for _, msg := range r.Smartctl.Messages {
		if strings.EqualFold(msg.Severity, "error") {
			return true
		}
	}
	return false
}

type smartctlInventoryJSON struct {
	ModelName    string `json:"model_name"`
	SerialNumber string `json:"serial_number"`
}

// Unreadable is reported when the drive is present but its power mode could not
// be determined (#204/#211/#212). Every alternative is a lie: STANDBY renders a
// dead drive as the best-behaved one on the dashboard, ACTIVE is the same
// mistake pointing the other way, and dropping it from /drives raises
// drive_vanished ("check power and cabling") for hardware that is plugged in
// and answering.
const Unreadable = "UNREADABLE"

// Unsupported is a drive whose power state is deliberately not read: a SCSI
// transport, which no command we send can be validated against yet (#355).
const Unsupported = "UNSUPPORTED"

// smartctl's ataCheckPowerMode returns -1 when the command itself failed.
const powerModeCheckFailed = -1

// State queries the drive's current power state without waking it, resolving in
// this order:
//
//  1. power_mode.name from JSON (smartmontools >= 7.5), trusted whatever the
//     exit code says — smartctl only reports a power mode for a device it
//     actually opened and read. The exception is ata_value -1: a CHECK POWER
//     MODE that failed, which smartctl names SLEEP (#356).
//  2. Exit bit 1 with parseable JSON and no error logged: genuinely STANDBY,
//     the common case on every spun-down drive.
//  3. Everything else — failed open, unparseable response, timed-out query, no
//     power mode reported — is Unreadable. Different causes, one honest answer.
//
// A non-nil error means smartctl could not be run at all: a build or deployment
// fault affecting every drive, not a property of this one.
func State(device string) (string, error) {
	out, exitCode, err := hostcmd.SmartctlInfo(device)
	if err != nil {
		// A timed-out read means the drive stopped responding, not that it is
		// gone — it is still listed and still physically present.
		if errors.Is(err, hostcmd.ErrHostTimeout) {
			return Unreadable, nil
		}
		return "", err
	}

	var result smartctlStateJSON
	jsonErr := json.Unmarshal(out, &result)
	if jsonErr == nil && result.PowerMode != nil && result.PowerMode.Name != "" {
		// A genuinely SLEEPing ATA drive fails the command the same way; TrueNAS
		// never sends SLEEP (hdparm -Y), only STANDBY, so -1 is a failed read.
		if result.PowerMode.AtaValue == powerModeCheckFailed {
			return Unreadable, nil
		}
		return result.PowerMode.Name, nil
	}

	// A real standby always emits valid JSON, so unparseable output means
	// smartctl never got far enough to say anything.
	standbyEarlyExit := exitCode&2 != 0 && jsonErr == nil && !result.loggedError()
	if standbyEarlyExit {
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

// Inventory reads drive identity on every GET /drives poll (~30s per drive)
// without reading SMART attrs. It never returns an error: callers get partial
// data on failure rather than losing the drive.
func Inventory(device string) (DiskInfo, error) {
	const standbyExitCode = 2
	out, exitCode, err := hostcmd.SmartctlInfo(device)
	switch {
	case err != nil:
		slog.Warn("smartctl inventory failed", "device", device, "err", err)
	case exitCode & ^standbyExitCode != 0:
		slog.Debug("smartctl inventory non-zero exit", "device", device, "exit_code", exitCode)
	}
	return parseDiskInfo(device, out), nil
}

// Standby sends STANDBY IMMEDIATE via hdparm -y. Requires CAP_SYS_RAWIO.
// Debug/test use only.
func Standby(device string) error {
	if out, err := hostcmd.HdparmStandby(device); err != nil {
		return fmt.Errorf("hdparm -y %s: %w: %s", device, err, strings.TrimSpace(string(out)))
	}
	return nil
}
