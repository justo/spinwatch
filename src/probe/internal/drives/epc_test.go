package drives

import "testing"

func TestIsSpinning(t *testing.T) {
	cases := []struct {
		state string
		want  bool
	}{
		{"ACTIVE", true},
		{"ACTIVE OR IDLE", true},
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

func TestParseEPCSettings_UnrecognisedOutput(t *testing.T) {
	_, ok := parseEPCSettings([]byte("command not understood\n"))
	if ok {
		t.Error("expected ok = false for unrecognised output")
	}
}

func TestParseEPCSettings_DisabledEPC(t *testing.T) {
	timers, ok := parseEPCSettings([]byte("EPC Feature: Disabled\n"))
	if !ok {
		t.Fatal("expected ok = true — the enabled line itself is a finding")
	}
	if timers.EPCEnabled {
		t.Error("EPCEnabled = true, want false")
	}
}
