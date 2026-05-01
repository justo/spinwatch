// Package poller polls disk power state via smartctl and emits state transitions.
package poller

import (
	"context"
	"log/slog"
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
