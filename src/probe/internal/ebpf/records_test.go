package ebpf

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestParseDevRoundTripsThroughTheKernelEncoding(t *testing.T) {
	for _, s := range []string{"0:57", "0:1048575", "4095:0", "8:16"} {
		d, err := ParseDev(s)
		if err != nil {
			t.Fatalf("ParseDev(%q): %v", s, err)
		}
		if got := devFromKernel(d.kernel()); got != d || got.String() != s {
			t.Errorf("%q: round trip gave %v", s, got)
		}
	}
	if got, _ := ParseDev("0:57"); got.kernel() != 57 {
		t.Errorf("0:57 encodes to %d, want 57 (MKDEV(0,57))", got.kernel())
	}
	if got, _ := ParseDev("1:2"); got.kernel() != 1<<20|2 {
		t.Errorf("1:2 encodes to %#x, want major<<20|minor", got.kernel())
	}
}

func TestParseDevRejectsWhatTheKernelCannotHold(t *testing.T) {
	for _, s := range []string{"", "57", "0:", "a:1", "4096:0", "0:1048576", "-1:2"} {
		if _, err := ParseDev(s); err == nil {
			t.Errorf("ParseDev(%q) accepted", s)
		}
	}
}

func TestDatasetPool(t *testing.T) {
	for name, want := range map[string]string{"tank": "tank", "tank/media": "tank", "pool2/a/b": "pool2"} {
		if got := (Dataset{Name: name}).Pool(); got != want {
			t.Errorf("Pool(%q) = %q, want %q", name, got, want)
		}
	}
}

func TestStartTicksMatchesProcStatUnits(t *testing.T) {
	p := Process{StartBoot: 123_456_789_012} // 123.456789012 s after boot
	if got := p.StartTicks(); got != 12345 {
		t.Errorf("StartTicks = %d, want 12345 (USER_HZ 100, truncated like nsec_to_clock_t)", got)
	}
}

func TestEnumNames(t *testing.T) {
	if HookRead.String() != "read" || HookTxCommit.String() != "tx_commit" || Hook(99).String() != "hook(99)" {
		t.Error("hook names")
	}
	if DropRWCallUnpaired.String() != "rw_call_unpaired" || DropProgramSkipped.String() != "program_skipped" || dropCount.String() != "drop(12)" || Drop(99).String() != "drop(99)" {
		t.Error("drop names")
	}
	if OpWrite.String() != "write" || Op(7).String() != "op(7)" {
		t.Error("op names")
	}
	for h := HookRead; h < hookCount; h++ {
		if hookNames[h] == "" {
			t.Errorf("hook %d has no name", h)
		}
	}
	for d := Drop(0); d < dropCount; d++ {
		if dropNames[d] == "" {
			t.Errorf("drop %d has no name", d)
		}
	}
}

func TestEveryLossLandsOnAStream(t *testing.T) {
	for d := Drop(0); d < dropCount; d++ {
		if _, ok := lostBy[d]; !ok && d != DropPoolNameTooLong {
			t.Errorf("drop %s is counted against no stream", d)
		}
	}
}

func TestSecondsAreTheObservedEndpoints(t *testing.T) {
	base := time.Unix(1_000, 0)
	if got := Seconds(base.Add(100*time.Millisecond), base.Add(900*time.Millisecond)); !slices.Equal(got, []int64{1000}) {
		t.Errorf("one second: %v", got)
	}
	if got := Seconds(base.Add(900*time.Millisecond), base.Add(1100*time.Millisecond)); !slices.Equal(got, []int64{1000, 1001}) {
		t.Errorf("straddling: %v", got)
	}
}

func TestSplitArgvDropsACutOffLastArgument(t *testing.T) {
	area := []byte("rsync\x00-a\x00https://user:hunter2@example.invalid/x\x00")
	cut := strings.Index(string(area), "@") // the kernel kept everything up to the '@'
	args, truncated := splitArgv(area[:cut], uint32(len(area)))
	if !truncated || !slices.Equal(args, []string{"rsync", "-a"}) {
		t.Errorf("cut inside the URL: %q truncated=%v", args, truncated)
	}
	whole, truncated := splitArgv(area, uint32(len(area)))
	if truncated || len(whole) != 3 || strings.Contains(whole[2], "hunter2") {
		t.Errorf("the whole URL is masked: %q truncated=%v", whole, truncated)
	}
	if args, truncated := splitArgv(area[:9], uint32(len(area))); !truncated || !slices.Equal(args, []string{"rsync", "-a"}) {
		t.Errorf("cut just after an argument's NUL keeps it: %q", args)
	}
}

// Every masking rule, cut at every byte: the kept arguments are always a prefix of the fully
// masked command line, so no cut can expose what the whole line would mask.
func TestSplitArgvIsSafeAtEveryCutOfEverySecretmaskCase(t *testing.T) {
	body, err := os.ReadFile("../secretmask/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases struct {
		Argv []struct{ In, Out []string } `json:"argv"`
	}
	if err := json.Unmarshal(body, &cases); err != nil {
		t.Fatal(err)
	}
	for _, c := range cases.Argv {
		area := []byte(strings.Join(c.In, "\x00") + "\x00")
		for cut := 0; cut < len(area); cut++ {
			args, truncated := splitArgv(area[:cut], uint32(len(area)))
			if !truncated || len(args) > len(c.Out) || !slices.Equal(args, c.Out[:len(args)]) {
				t.Errorf("%q cut at %d: %q, want a prefix of %q", c.In, cut, args, c.Out)
			}
		}
	}
}
