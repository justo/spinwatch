package drives

import (
	"errors"
	"regexp"
	"strconv"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// EPCTimers is a drive's real Extended Power Conditions configuration (#238),
// read on demand via openSeaChest. Every timer is nil when unreported; the
// zero value means "unknown", not "EPC is disabled" — callers keep those apart.
type EPCTimers struct {
	IdleAMs    *int64 `json:"idle_a_ms,omitempty"`
	IdleBMs    *int64 `json:"idle_b_ms,omitempty"`
	IdleCMs    *int64 `json:"idle_c_ms,omitempty"`
	StandbyYMs *int64 `json:"standby_y_ms,omitempty"`
	StandbyZMs *int64 `json:"standby_z_ms,omitempty"`
	EPCEnabled bool   `json:"epc_enabled"`
}

// EPCTimersFn matches ReadEPCTimers, injectable for tests.
type EPCTimersFn func(device string) (EPCTimers, error)

var errEPCUnparsed = errors.New("openSeaChest output matched no known EPC settings shape")

// ReadEPCTimers reads device's real EPC timers via openSeaChest. On-demand
// only: callers gate this on the drive's current power state (see isSpinning)
// so the read itself is never the reason a standby drive spins up.
func ReadEPCTimers(device string) (EPCTimers, error) {
	sg, err := sgDeviceFor(device)
	if err != nil {
		return EPCTimers{}, err
	}
	out, err := hostcmd.OpenSeaChestEPC(sg)
	if err != nil {
		return EPCTimers{}, err
	}
	timers, ok := parseEPCSettings(out)
	if !ok {
		return EPCTimers{}, errEPCUnparsed
	}
	return timers, nil
}

// isSpinning reports whether state means the platter is currently moving —
// the only condition under which an EPC read is safe to attempt without
// risking being the reason a standby drive spins up. Unreadable and empty
// count as "don't know", which is not spinning.
func isSpinning(state string) bool {
	if state == "" || state == Unreadable {
		return false
	}
	upper := strings.ToUpper(state)
	return !strings.Contains(upper, "STANDBY") && !strings.Contains(upper, "SLEEP")
}

// epcTimerLine anchors on the label and trailing ms figure, not field
// position — openSeaChest's prose output has varied across package versions.
var epcTimerLine = regexp.MustCompile(`(?i)^(idle[_ ]?a|idle[_ ]?b|idle[_ ]?c|standby[_ ]?y|standby[_ ]?z)\b.*?(\d+)\s*m?s\b`)

var epcEnabledLine = regexp.MustCompile(`(?i)EPC\s+Feature\s*(?:Set)?\s*:?\s*(Enabled|Disabled)`)

// parseEPCSettings never errors: an unrecognised shape reports ok=false, which
// callers treat as "timers unknown", per #238's "carry on" instruction — never
// as a hard failure. Not yet validated against real hardware output.
func parseEPCSettings(out []byte) (timers EPCTimers, ok bool) {
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if m := epcEnabledLine.FindStringSubmatch(line); m != nil {
			timers.EPCEnabled = strings.EqualFold(m[1], "Enabled")
			ok = true
			continue
		}
		m := epcTimerLine.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		ms, err := strconv.ParseInt(m[2], 10, 64)
		if err != nil {
			continue
		}
		ok = true
		assignEPCTimer(&timers, m[1], ms)
	}
	return timers, ok
}

func assignEPCTimer(timers *EPCTimers, label string, ms int64) {
	key := strings.ToLower(strings.NewReplacer("_", "", " ", "").Replace(label))
	switch key {
	case "idlea":
		timers.IdleAMs = &ms
	case "idleb":
		timers.IdleBMs = &ms
	case "idlec":
		timers.IdleCMs = &ms
	case "standbyy":
		timers.StandbyYMs = &ms
	case "standbyz":
		timers.StandbyZMs = &ms
	}
}
