package drives

import "testing"

// The exit code each fixture ships with; smartctl encodes drive state there and
// the fixture's own smartctl.exit_status records it.
func TestResolveState_Fixtures(t *testing.T) {
	cases := []struct {
		fixture  string
		exitCode int
		want     string
	}{
		{"spinning.json", 0, "ACTIVE or IDLE"},
		{"standby.json", 2, "STANDBY"},
		// No power_mode at all: only the exit bit says standby, and the
		// information-severity message must not read as a failed open.
		{"standby-no-power-mode.json", 2, "STANDBY"},
		// Same exit bit as a standby drive. The error-severity message is the
		// only thing separating them, and reading this as STANDBY would render
		// a dead drive as the best-behaved one on the dashboard (#204/#211).
		{"open-failed.json", 2, Unreadable},
	}
	for _, tc := range cases {
		t.Run(tc.fixture, func(t *testing.T) {
			if got := resolveState(hostFixture(t, "smartctl", tc.fixture), tc.exitCode); got != tc.want {
				t.Errorf("resolveState = %q, want %q", got, tc.want)
			}
		})
	}
}

// "ACTIVE or IDLE" is what smartctl reports for ATA power mode 0xFF, and it
// reaches the API verbatim. foldLabel is what lets the EPC gate recognise it —
// without that, a spinning drive would never have its timers read.
func TestSpinningGate_Fixtures(t *testing.T) {
	spinning := resolveState(hostFixture(t, "smartctl", "spinning.json"), 0)
	if !isSpinning(spinning) {
		t.Errorf("isSpinning(%q) = false; the EPC read would never be scheduled", spinning)
	}
	for _, name := range []string{"standby.json", "standby-no-power-mode.json", "open-failed.json"} {
		state := resolveState(hostFixture(t, "smartctl", name), 2)
		if isSpinning(state) {
			t.Errorf("%s: isSpinning(%q) = true; an EPC read would spin this drive up", name, state)
		}
	}
}

func TestParseDiskInfo_Fixtures(t *testing.T) {
	got := parseDiskInfo("/dev/sda", hostFixture(t, "smartctl", "spinning.json"))
	if got.Model != "ACME HDD4000A" || got.Serial != "SERIAL123" {
		t.Errorf("identity = %+v", got)
	}

	// Identity on a standby drive is the load-bearing case: Inventory runs on
	// every poll, and #60 compares serials to detect a replacement.
	standby := parseDiskInfo("/dev/sdb", hostFixture(t, "smartctl", "standby.json"))
	if standby.Model == "" || standby.Serial == "" {
		t.Errorf("standby drive lost its identity: %+v", standby)
	}

	// A failed open carries no identity, and must not invent one.
	failed := parseDiskInfo("/dev/sdz", hostFixture(t, "smartctl", "open-failed.json"))
	if failed.Model != "" || failed.Serial != "" {
		t.Errorf("failed open reported identity: %+v", failed)
	}
}
