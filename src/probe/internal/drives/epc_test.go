package drives

import "testing"

func TestIsSpinning(t *testing.T) {
	cases := []struct {
		state string
		want  bool
	}{
		{"ACTIVE", true},
		{"ACTIVE OR IDLE", true},
		{"ACTIVE_OR_IDLE", true},
		{"IDLE", true},
		{"IDLE_A", true},
		{"IDLE_B", true},
		{"IDLE_C", true},
		{"STANDBY", false},
		{"STANDBY_Y", false},
		{"STANDBY_Z", false},
		{"SLEEP", false},
		{Unreadable, false},
		{"", false},
		// The gate is an allowlist: a mode smartctl has not taught us yet must
		// not be assumed safe to poke.
		{"LOW_RPM", false},
		{"UNKNOWN(0x42)", false},
	}
	for _, tc := range cases {
		if got := isSpinning(tc.state); got != tc.want {
			t.Errorf("isSpinning(%q) = %v, want %v", tc.state, got, tc.want)
		}
	}
}

func TestParseEPCSettings(t *testing.T) {
	out := []byte(`
openSeaChest_PowerControl - drive information
EPC Feature: Enabled
Idle_A Timer      : 8000 ms
Idle_B Timer      : 60000 ms
Standby_Z Timer   : 1800000 ms
`)
	timers, ok := parseEPCSettings(out)
	if !ok {
		t.Fatal("expected ok = true")
	}
	if timers.IdleAMs == nil || *timers.IdleAMs != 8000 {
		t.Errorf("IdleAMs = %v, want 8000", timers.IdleAMs)
	}
	if timers.IdleBMs == nil || *timers.IdleBMs != 60000 {
		t.Errorf("IdleBMs = %v, want 60000", timers.IdleBMs)
	}
	if timers.IdleCMs != nil {
		t.Errorf("IdleCMs = %v, want nil (not reported)", timers.IdleCMs)
	}
	if timers.StandbyZMs == nil || *timers.StandbyZMs != 1800000 {
		t.Errorf("StandbyZMs = %v, want 1800000", timers.StandbyZMs)
	}
	if !timers.EPCEnabled {
		t.Error("EPCEnabled = false, want true")
	}
}

// A unit that is not milliseconds is converted, never stored as if it were —
// the field is named …Ms and #226 compares it against a configured value.
func TestParseEPCSettings_ConvertsUnits(t *testing.T) {
	timers, ok := parseEPCSettings([]byte("Idle A Timer: 8 s\nStandby Z Timer: 30 minutes\n"))
	if !ok {
		t.Fatal("expected ok = true")
	}
	if timers.IdleAMs == nil || *timers.IdleAMs != 8_000 {
		t.Errorf("IdleAMs = %v, want 8000", timers.IdleAMs)
	}
	if timers.StandbyZMs == nil || *timers.StandbyZMs != 1_800_000 {
		t.Errorf("StandbyZMs = %v, want 1800000", timers.StandbyZMs)
	}
}

// The failure that matters: openSeaChest's table prints the timer as a count
// of scale units ("1000 *100ms" = 100 s). Picking the figure next to the unit
// would report 100 ms — a wrong value, cached and served as ground truth.
func TestParseEPCSettings_ScaleMarkerIsNotAValue(t *testing.T) {
	out := []byte("EPC Feature: Enabled\n\tIdle A     1000  *100ms    1000 *100ms   1000 *100ms      Y        Y       Y\n")
	if timers, ok := parseEPCSettings(out); ok {
		t.Errorf("expected unknown for a scale-marker table, got %v (IdleA=%v)", ok, timers.IdleAMs)
	}
}

func TestParseEPCSettings_AmbiguousColumnsAreUnknown(t *testing.T) {
	// Current / Default / Saved on one row: no way to know which column is
	// the live timer, so the read fails rather than guessing the first.
	if _, ok := parseEPCSettings([]byte("Idle B     12000 ms   9000 ms   12000 ms\n")); ok {
		t.Error("expected unknown for a multi-column timer row")
	}
}

func TestParseEPCSettings_ImplausibleMagnitudeIsUnknown(t *testing.T) {
	if _, ok := parseEPCSettings([]byte("Idle A Timer: 99999999999 hours\n")); ok {
		t.Error("expected unknown for a figure no timer can hold")
	}
}

// A section heading carries the label but no figure; it is not a timer line
// and must not fail the read on its own.
func TestParseEPCSettings_LabelWithoutFigureIsSkipped(t *testing.T) {
	timers, ok := parseEPCSettings([]byte("EPC Feature: Enabled\nIdle A:\nIdle A Timer: 8000 ms\n"))
	if !ok {
		t.Fatal("expected ok = true")
	}
	if timers.IdleAMs == nil || *timers.IdleAMs != 8000 {
		t.Errorf("IdleAMs = %v, want 8000", timers.IdleAMs)
	}
}

func TestParseEPCSettings_UnrecognisedOutput(t *testing.T) {
	if _, ok := parseEPCSettings([]byte("command not understood\n")); ok {
		t.Error("expected ok = false for unrecognised output")
	}
}

// "EPC enabled" with no timer this parser could read is not a finding — it is
// a shape we did not understand, and reporting it as a known-empty reading
// would have #226 compare TrueNAS' setting against nothing.
func TestParseEPCSettings_EnabledWithNoTimersIsUnknown(t *testing.T) {
	if _, ok := parseEPCSettings([]byte("EPC Feature: Enabled\n")); ok {
		t.Error("expected ok = false when no timer could be read")
	}
}

func TestParseEPCSettings_DisabledEPC(t *testing.T) {
	timers, ok := parseEPCSettings([]byte("EPC Feature: Disabled\n"))
	if !ok {
		t.Fatal("expected ok = true — the disabled line itself is a finding")
	}
	if timers.EPCEnabled {
		t.Error("EPCEnabled = true, want false")
	}
}
