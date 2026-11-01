package drives

import (
	"encoding/json"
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
	StateFn     func(device string) (PowerReading, error)
	InventoryFn func(device string) (DiskInfo, error)
	StandbyFn   func(device string) error
)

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

func parseDiskInfo(device string, out []byte) DiskInfo {
	var result smartctlInventoryJSON
	json.Unmarshal(out, &result) //nolint:errcheck

	return DiskInfo{
		Device: device,
		Model:  result.ModelName,
		Serial: result.SerialNumber,
	}
}

// Inventory reads drive identity with smartctl --info, which sends IDENTIFY
// DEVICE to an awake drive. IdentityCache decides when; never per tick (#407).
// It never returns an error: callers get partial data on failure.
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
