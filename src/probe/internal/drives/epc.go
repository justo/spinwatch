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

// EPCTimer is one power state's Current Timer. Enabled is openSeaChest's `*`
// marker; a disabled timer still carries the value it would use, so collapsing
// the two would report "spins down after 0ms" for a drive that never spins down.
type EPCTimer struct {
	Enabled bool  `json:"enabled"`
	Ms      int64 `json:"ms"`
}

// EPCTimers is a drive's real Extended Power Conditions configuration (#238).
// A nil timer means the drive did not report that state at all, which is
// ordinary — no drive reports all five. Supported is false for a drive that
// answers "not supported"; that is a finding, not a failure to read one.
type EPCTimers struct {
	IdleA     *EPCTimer `json:"idle_a,omitempty"`
	IdleB     *EPCTimer `json:"idle_b,omitempty"`
	IdleC     *EPCTimer `json:"idle_c,omitempty"`
	StandbyY  *EPCTimer `json:"standby_y,omitempty"`
	StandbyZ  *EPCTimer `json:"standby_z,omitempty"`
	Supported bool      `json:"supported"`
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
//
// UNVALIDATED(#275): the spellings smartctl actually emits for power_mode.name
// have never been read off this array. A missing one silently retires EPC for
// that drive; a wrong one added here spins a sleeping drive up.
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

// One table row: the label, then the Current Timer with its `*` enabled marker.
// The remaining columns (Default, Saved, Recovery) are deliberately not read —
// Current is the only one describing the drive's live configuration.
var epcRow = regexp.MustCompile(`^(Idle A|Idle B|Idle C|Standby Y|Standby Z)\s+(\*?)(\d+)\b`)

// openSeaChest states the scale once, above the table, and prints bare numbers
// in it: "All times are in 100 milliseconds". A guessed scale would be shown to
// an operator as a fact about their drive, so a table with no scale line is refused.
var epcScaleLine = regexp.MustCompile(`(?i)All times are in\s+(?:(\d+)\s*)?(milli|micro)?seconds`)

var epcTableHeader = regexp.MustCompile(`^Name\s+Current Timer`)

// A drive with no EPC support says so in prose and exits non-zero. That is an
// answer about the drive, not a shape we failed to read.
var epcUnsupported = regexp.MustCompile(`(?i)EPC Settings not supported`)

// maxEPCTimerMs rejects a figure no drive timer can hold — a column index or a
// serial caught by a shape we misread, not a timer.
const maxEPCTimerMs = int64(30 * 24 * time.Hour / time.Millisecond)

// parseEPCSettings never errors: an unrecognised shape reports ok=false, which
// callers treat as "timers unknown" per #238. Validated against real openSeaChest
// 3.4.0 output in test/hostsim/testdata/epc (#270).
func parseEPCSettings(out []byte) (timers EPCTimers, ok bool) {
	var scaleMs int64
	var inTable, sawRow bool

	for _, line := range strings.Split(string(out), "\n") {
		trimmed := strings.TrimSpace(line)

		if epcUnsupported.MatchString(trimmed) {
			return EPCTimers{Supported: false}, true
		}
		if m := epcScaleLine.FindStringSubmatch(trimmed); m != nil {
			scaleMs, ok = epcScaleMs(m[1], m[2])
			if !ok {
				return EPCTimers{}, false
			}
			continue
		}
		if epcTableHeader.MatchString(trimmed) {
			inTable = true
			continue
		}
		if !inTable {
			continue
		}
		row := epcRow.FindStringSubmatch(trimmed)
		if row == nil {
			// The table ends at the first line that is not a row. Anything after
			// it is another section, and reading on would mine it for numbers.
			if trimmed != "" {
				inTable = false
			}
			continue
		}
		// A row before the scale line means the shape moved; refuse rather than
		// assume the 100ms this build happens to use.
		if scaleMs == 0 {
			return EPCTimers{}, false
		}
		units, err := strconv.ParseInt(row[3], 10, 64)
		if err != nil || units > maxEPCTimerMs/scaleMs {
			return EPCTimers{}, false
		}
		sawRow = true
		assignEPCTimer(&timers, row[1], EPCTimer{Enabled: row[2] == "*", Ms: units * scaleMs})
	}

	timers.Supported = sawRow
	return timers, sawRow
}

// epcScaleMs turns "100" + "milli" into the milliseconds one table unit means.
func epcScaleMs(count, prefix string) (int64, bool) {
	n := int64(1)
	if count != "" {
		parsed, err := strconv.ParseInt(count, 10, 64)
		if err != nil || parsed <= 0 {
			return 0, false
		}
		n = parsed
	}
	switch strings.ToLower(prefix) {
	case "milli":
		return n, true
	case "":
		return n * 1000, true
	}
	// Microseconds would round a timer to nothing; no build is known to use
	// them, so refuse rather than invent a rounding rule.
	return 0, false
}

func assignEPCTimer(timers *EPCTimers, label string, timer EPCTimer) {
	switch foldLabel(label) {
	case "IDLEA":
		timers.IdleA = &timer
	case "IDLEB":
		timers.IdleB = &timer
	case "IDLEC":
		timers.IdleC = &timer
	case "STANDBYY":
		timers.StandbyY = &timer
	case "STANDBYZ":
		timers.StandbyZ = &timer
	}
}
