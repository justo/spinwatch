// Package poller polls disk power state via smartctl and emits state transitions.
package poller

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os/exec"
	"strings"
	"time"
)

// Transition is emitted whenever a drive's power state changes.
type Transition struct {
	Device string
	From   string // raw state string, e.g. "IDLE_B", "STANDBY"
	To     string // raw state string, e.g. "STANDBY", "ACTIVE"
	At     time.Time
}

// SmartctlFn queries a device's current power state without waking it.
//
// Returned raw state strings:
//   - smartmontools >= 7.5 (power_mode JSON field): "ACTIVE or IDLE", "IDLE",
//     "IDLE_A", "IDLE_B", "IDLE_C", "STANDBY_Y", "STANDBY", "SLEEP"
//   - smartmontools < 7.5 (exit-code fallback): "ACTIVE" or "STANDBY"
//
// EPC sub-states (IDLE_A/B/C, STANDBY_Y) require ACS-4 drives and smctl >= 7.5.
// APM drives (e.g. HGST) only ever report "ACTIVE or IDLE", "IDLE", or "STANDBY".
type SmartctlFn func(device string) (string, error)

// smartctlPowerMode is the power_mode JSON structure added in smartmontools 7.5.
// On 7.4 (current TrueNAS Scale), this field is absent — we fall back to exit code.
type smartctlPowerMode struct {
	AtaValue int    `json:"ata_value"` // raw CHECK POWER MODE byte: 0x00, 0x81, 0xFF, etc.
	Name     string `json:"name"`      // "ACTIVE or IDLE", "IDLE_A", "STANDBY", etc.
}

type smartctlJSON struct {
	PowerMode *smartctlPowerMode `json:"power_mode"` // nil on smctl < 7.5
}

// DefaultSmartctl runs `smartctl -j -n standby -d sat -i` and returns the drive's
// current power state as a raw string.
//
// Detection strategy (in priority order):
//  1. power_mode.name from JSON — available on smartmontools >= 7.5. Gives full EPC
//     sub-state granularity on ACS-4 drives (IDLE_A/B/C, STANDBY_Y).
//  2. Exit code bit 1 (FAILPOWER) — reliable on all smctl versions. Bit 1 set means
//     the drive is in standby or sleep (spun down). Returns "STANDBY".
//  3. Exit code 0 with no power_mode field — drive is active. Returns "ACTIVE".
//
// -d sat: inside a Docker container, SATA drives auto-detect as plain SCSI, which
// prevents the ATA CHECK POWER MODE command from being issued and omits power_mode
// from JSON output. Forcing SAT (SCSI-ATA Translation) passthrough fixes this.
// Requires SYS_RAWIO capability (or privileged: true) on the container.
//
// Safe: -n standby causes smctl to exit before issuing any command that would wake
// a sleeping drive. No spinup occurs.
func DefaultSmartctl(device string) (string, error) {
	cmd := exec.Command("smartctl", "-j", "-n", "standby", "-d", "sat", "-i", device)
	// Output() returns stdout even on non-zero exit. JSON always goes to stdout.
	out, err := cmd.Output()

	exitCode := 0
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
			// Bit 1 (0x02) = FAILPOWER = drive in low-power mode — expected, not an error.
			// Any other bits indicate a real problem (open failed, SMART error, etc.).
			if exitCode & ^2 != 0 {
				return "", fmt.Errorf("smartctl exit %d: %w", exitCode, err)
			}
		} else {
			return "", err
		}
	}

	// Parse power_mode from JSON (smartmontools >= 7.5 only).
	var result smartctlJSON
	if jsonErr := json.Unmarshal(out, &result); jsonErr == nil && result.PowerMode != nil && result.PowerMode.Name != "" {
		return result.PowerMode.Name, nil
	}

	// Fallback: exit code bit 1 is set → drive is in standby or sleep.
	if exitCode&2 != 0 {
		return "STANDBY", nil
	}
	return "ACTIVE", nil
}

// normalizePowerMode canonicalises the power_mode.name strings from smartmontools.
// Values come from the ATA CHECK POWER MODE command (opcode 0xE5) return byte mapping
// in smartmontools ataprint.cpp. We preserve them verbatim except for the legacy
// "ACTIVE OR IDLE" string (returned by older ATA drives) which we normalise to "ACTIVE".
func normalizePowerMode(raw string) string {
	// "ACTIVE or IDLE" / "ACTIVE OR IDLE" — older ATA drives and ACS-2 drives return
	// this when busy/active. Normalise to "ACTIVE" for consistent downstream mapping.
	up := strings.ToUpper(strings.TrimSpace(raw))
	if up == "ACTIVE OR IDLE" {
		return "ACTIVE"
	}
	// All other values ("IDLE", "IDLE_A", "IDLE_B", "IDLE_C", "STANDBY_Y",
	// "STANDBY", "SLEEP") are returned verbatim — they are already canonical.
	return strings.TrimSpace(raw)
}

// Poller polls a single device on a fixed interval and sends transitions to out.
type Poller struct {
	device   string
	interval time.Duration
	smartctl SmartctlFn
	log      *slog.Logger
	out      chan<- Transition
}

func New(device string, interval time.Duration, smartctl SmartctlFn, log *slog.Logger, out chan<- Transition) *Poller {
	return &Poller{device: device, interval: interval, smartctl: smartctl, log: log, out: out}
}

func (p *Poller) Run(ctx context.Context) {
	var last string

	poll := func(t time.Time) {
		raw, err := p.smartctl(p.device)
		if err != nil {
			if p.log != nil {
				p.log.Warn("smartctl error", "device", p.device, "err", err)
			}
			return
		}
		state := normalizePowerMode(raw)
		if state != last {
			p.out <- Transition{Device: p.device, From: last, To: state, At: t}
		}
		last = state
	}

	// Poll immediately on start so the initial state is recorded without
	// waiting for the first tick interval.
	poll(time.Now())

	ticker := time.NewTicker(p.interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case t := <-ticker.C:
			poll(t)
		}
	}
}
