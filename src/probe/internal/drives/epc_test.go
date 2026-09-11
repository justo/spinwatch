package drives

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Every case here is real openSeaChest 3.4.0 output (#270), not a shape we
// invented — which is the whole point, since the previous parser was written
// from documentation and matched none of it.
func fixture(t *testing.T, name string) []byte {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "epc", name))
	if err != nil {
		t.Fatalf("reading fixture: %v", err)
	}
	return body
}

func timerOf(t *testing.T, got *EPCTimer, wantEnabled bool, wantMs int64) {
	t.Helper()
	if got == nil {
		t.Fatalf("timer not reported, want {enabled:%v ms:%d}", wantEnabled, wantMs)
	}
	if got.Enabled != wantEnabled || got.Ms != wantMs {
		t.Errorf("timer = {enabled:%v ms:%d}, want {enabled:%v ms:%d}", got.Enabled, got.Ms, wantEnabled, wantMs)
	}
}

// The scale is declared once above the table ("All times are in 100
// milliseconds") and the rows carry bare numbers, so 18000 units is 30 minutes.
func TestParseEPCSettings_Scale(t *testing.T) {
	timers, ok := parseEPCSettings(fixture(t, "no-standby-y.txt"))
	if !ok {
		t.Fatal("real output must parse")
	}
	timerOf(t, timers.StandbyZ, true, 30*60*1000)
	timerOf(t, timers.IdleA, true, 100)
	timerOf(t, timers.IdleB, true, 2*60*1000)
}

// `*` means the timer is enabled — it is not a scale marker, which is what the
// first parser assumed. An unstarred 0 is a reported-and-off timer, and must
// not read the same as a state the drive never mentioned.
func TestParseEPCSettings_EnabledMarker(t *testing.T) {
	timers, ok := parseEPCSettings(fixture(t, "all-states.txt"))
	if !ok {
		t.Fatal("real output must parse")
	}
	for name, got := range map[string]*EPCTimer{
		"idle a": timers.IdleA, "idle b": timers.IdleB, "idle c": timers.IdleC,
		"standby y": timers.StandbyY, "standby z": timers.StandbyZ,
	} {
		if got == nil {
			t.Fatalf("%s: reported by the drive, so it must not be nil", name)
		}
		if got.Enabled || got.Ms != 0 {
			t.Errorf("%s = %+v, want disabled at 0", name, *got)
		}
	}
}

// No drive reports all five states. A missing row is nil, which is a different
// answer from a row that says zero.
func TestParseEPCSettings_MissingRowsAreNil(t *testing.T) {
	noIdleA, ok := parseEPCSettings(fixture(t, "no-idle-a.txt"))
	if !ok {
		t.Fatal("real output must parse")
	}
	if noIdleA.IdleA != nil {
		t.Error("Idle A is absent from this drive's table; want nil")
	}
	timerOf(t, noIdleA.IdleB, true, 10*1000)
	timerOf(t, noIdleA.StandbyY, false, 0)
	timerOf(t, noIdleA.StandbyZ, true, 30*60*1000)

	noStandbyY, ok := parseEPCSettings(fixture(t, "no-standby-y.txt"))
	if !ok {
		t.Fatal("real output must parse")
	}
	if noStandbyY.StandbyY != nil {
		t.Error("Standby Y is absent from this drive's table; want nil")
	}
	// Disabled while its default is 6000 — reading the wrong column would say
	// this drive idles down after 10 minutes when it never does.
	timerOf(t, noStandbyY.IdleC, false, 0)
}

// An SSD answering "not supported" has told us something true. It parses, with
// Supported false — not an unreadable shape.
func TestParseEPCSettings_Unsupported(t *testing.T) {
	timers, ok := parseEPCSettings(fixture(t, "unsupported.txt"))
	if !ok {
		t.Fatal("an explicit 'not supported' is an answer, not a parse failure")
	}
	if timers.Supported {
		t.Error("Supported = true for a drive that said it is not")
	}
	if timers.StandbyZ != nil {
		t.Error("no table means no timers")
	}
}

func TestParseEPCSettings_Refusals(t *testing.T) {
	real := string(fixture(t, "no-standby-y.txt"))

	cases := map[string]string{
		"nothing recognisable": "some other tool's output\n",
		// Guessing the scale is the silent-wrong-value failure: 18000 could be
		// 30 minutes or 5 hours depending on a line this build happens to print.
		"table with no scale line": strings.Replace(real, "All times are in 100 milliseconds", "", 1),
		"scale in an unknown unit": strings.Replace(real, "100 milliseconds", "100 microseconds", 1),
		"implausible magnitude":    strings.Replace(real, "*18000 ", "*999999999999 ", 1),
	}
	for name, body := range cases {
		t.Run(name, func(t *testing.T) {
			if _, ok := parseEPCSettings([]byte(body)); ok {
				t.Error("expected a refusal")
			}
		})
	}
}

// The table ends at the first non-row line. Numbers in a later section must not
// be mined as timers.
func TestParseEPCSettings_StopsAtEndOfTable(t *testing.T) {
	body := string(fixture(t, "no-standby-y.txt")) + "\n===Some Other Section===\nIdle A     *9999\n"

	timers, ok := parseEPCSettings([]byte(body))
	if !ok {
		t.Fatal("must still parse")
	}
	timerOf(t, timers.IdleA, true, 100)
}

func TestIsSpinning(t *testing.T) {
	for _, spinning := range []string{"ACTIVE", "ACTIVE_OR_IDLE", "IDLE", "IDLE_A", "IDLE_B", "IDLE_C"} {
		if !isSpinning(spinning) {
			t.Errorf("%q should read as spinning", spinning)
		}
	}
	// An allowlist, so anything unrecognised is "not spinning": a false negative
	// costs one unread timer, a false positive wakes a sleeping drive.
	for _, asleep := range []string{"STANDBY", "STANDBY_Y", "STANDBY_Z", "SLEEP", "Unreadable", "", "NEW_MODE"} {
		if isSpinning(asleep) {
			t.Errorf("%q must not read as spinning", asleep)
		}
	}
}
