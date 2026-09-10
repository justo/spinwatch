package drives

import (
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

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
// only, off the request path: EPCCache calls this in the background and only
// for a drive already observed spinning (see isSpinning), so the read is never
// the reason a standby drive wakes and never delays GET /drives.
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
		return EPCTimers{}, fmt.Errorf("%w (device %s)", errEPCUnparsed, device)
	}
	return timers, nil
}

// spinningStates are the smartctl power modes whose platters are turning
// (the `state` values in docs/REQUIREMENTS.md, "GET /drives"). The gate is an
// allowlist, not a STANDBY/SLEEP denylist: a mode a future smartctl invents,
// Unreadable, and "" all have to read as "not spinning", because a false
// negative costs a timer we never read while a false positive costs the one
// thing #238 forbids — being the reason a sleeping drive spins up.
var spinningStates = map[string]bool{
	"ACTIVE":       true,
	"ACTIVEORIDLE": true,
	"IDLE":         true,
	"IDLEA":        true,
	"IDLEB":        true,
	"IDLEC":        true,
}

func isSpinning(state string) bool { return spinningStates[foldLabel(state)] }

// foldLabel upper-cases and drops the separators openSeaChest and smartctl
// disagree about, so "Idle_A", "idle a" and "IDLE-A" are one key.
func foldLabel(s string) string {
	return strings.ToUpper(strings.NewReplacer("_", "", " ", "", "-", "").Replace(s))
}

// epcTimerLabel matches only the leading power-state label. The value is
// extracted separately because openSeaChest's columns — not its labels — are
// where the ambiguity lives.
var epcTimerLabel = regexp.MustCompile(`(?i)^\W*(idle[_ -]?a|idle[_ -]?b|idle[_ -]?c|standby[_ -]?y|standby[_ -]?z)\b`)

// epcTimerValue matches a figure bound to an explicit unit, capturing any `*`
// that precedes it. A starred figure is a scale marker ("1000 *100ms" means
// 1000 units of 100 ms), so reading it as the timer would report 100 ms for a
// 100-second timer — the exact silent-wrong-value failure this parser must not
// have. Longest unit first so "ms" wins over "m".
var epcTimerValue = regexp.MustCompile(`(?i)(\*?)(\d+)\s*(milliseconds?|msecs?|ms|seconds?|secs?|minutes?|mins?|hours?|hrs?|s|m|h)\b`)

var epcUnitToMs = map[string]int64{
	"ms": 1, "msec": 1, "msecs": 1, "millisecond": 1, "milliseconds": 1,
	"s": 1000, "sec": 1000, "secs": 1000, "second": 1000, "seconds": 1000,
	"m": 60_000, "min": 60_000, "mins": 60_000, "minute": 60_000, "minutes": 60_000,
	"h": 3_600_000, "hr": 3_600_000, "hrs": 3_600_000, "hour": 3_600_000, "hours": 3_600_000,
}

// maxEPCTimerMs rejects a figure no drive timer can hold — a column index or a
// serial number caught by a shape we misread, not a timer.
const maxEPCTimerMs = int64(30 * 24 * time.Hour / time.Millisecond)

var epcEnabledLine = regexp.MustCompile(`(?i)EPC\s+Feature\s*(?:Set)?\s*:?\s*(Enabled|Disabled)`)

// UNVALIDATED(#270): the shapes below were written from openSeaChest's
// documented fields and have never been checked against a real drive.
//
// parseEPCSettings never errors: an unrecognised shape reports ok=false, which
// callers treat as "timers unknown", per #238's "carry on" instruction. It
// refuses harder than that too — a line whose timer could be one of several
// figures (multi-column output, a `*100ms` scale marker) fails the whole read
// rather than picking one, because a wrong timer is worse than no timer: #226
// compares this against TrueNAS' configured value and would report a
// divergence that does not exist. Still not validated against real hardware
// output, so an unreadable shape is the expected outcome, not a bug.
func parseEPCSettings(out []byte) (timers EPCTimers, ok bool) {
	var sawTimer, sawEnabledLine bool
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if m := epcEnabledLine.FindStringSubmatch(line); m != nil {
			timers.EPCEnabled = strings.EqualFold(m[1], "Enabled")
			sawEnabledLine = true
			continue
		}
		label := epcTimerLabel.FindStringSubmatch(line)
		if label == nil {
			continue
		}
		ms, found, ambiguous := epcTimerValueMs(line[len(label[0]):])
		if ambiguous {
			return EPCTimers{}, false
		}
		if !found {
			continue // a label with no figure: a section heading, not a timer
		}
		sawTimer = true
		assignEPCTimer(&timers, label[1], ms)
	}
	// "EPC enabled, no timers reported" is not a state a drive can be in; it
	// means the timers were printed in a shape this parser did not recognise.
	return timers, sawTimer || (sawEnabledLine && !timers.EPCEnabled)
}

// epcTimerValueMs returns the single unambiguous timer on rest. Anything else
// — no figure, several figures, a scale marker, an implausible magnitude — is
// reported rather than guessed at.
func epcTimerValueMs(rest string) (ms int64, found, ambiguous bool) {
	for _, m := range epcTimerValue.FindAllStringSubmatch(rest, -1) {
		if m[1] == "*" {
			return 0, false, true
		}
		value, err := strconv.ParseInt(m[2], 10, 64)
		if err != nil {
			return 0, false, true
		}
		unit := epcUnitToMs[strings.ToLower(m[3])]
		if unit == 0 || value > maxEPCTimerMs/unit {
			return 0, false, true
		}
		if found {
			return 0, false, true // several candidates, no way to pick
		}
		ms, found = value*unit, true
	}
	return ms, found, false
}

func assignEPCTimer(timers *EPCTimers, label string, ms int64) {
	switch foldLabel(label) {
	case "IDLEA":
		timers.IdleAMs = &ms
	case "IDLEB":
		timers.IdleBMs = &ms
	case "IDLEC":
		timers.IdleCMs = &ms
	case "STANDBYY":
		timers.StandbyYMs = &ms
	case "STANDBYZ":
		timers.StandbyZMs = &ms
	}
}
