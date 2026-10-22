package journal

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

var update = flag.Bool("update", false, "rewrite derived testdata")

var captureDir = filepath.Join("..", "..", "test", "hostsim", "testdata", "journalctl")

// A small captured-style batch of journalctl --output json lines. Real journald
// records carry many more fields; parse only reads the ones we model.
const sample = `{"__REALTIME_TIMESTAMP":"1718500000000000","_PID":"811","_COMM":"smartd","_SYSTEMD_UNIT":"smartd.service","MESSAGE":"Device: /dev/sda, opened"}
{"__REALTIME_TIMESTAMP":"1718500001000000","_PID":"902","_COMM":"middlewared","_SYSTEMD_UNIT":"middlewared.service","MESSAGE":"disk.query"}
{"__REALTIME_TIMESTAMP":"1718500002000000","_PID":"55","_COMM":"zed","SYSLOG_IDENTIFIER":"zed","MESSAGE":"eid=42 class=scrub_start pool=tank"}
{"__REALTIME_TIMESTAMP":"1718500003000000","_PID":"123","_COMM":"sshd","_SYSTEMD_UNIT":"ssh.service","MESSAGE":"Accepted publickey for root"}
{"__REALTIME_TIMESTAMP":"1718500004000000","_PID":"4242","_COMM":"zpool","MESSAGE":"status -t tank"}
not json — should be skipped`

func TestParse_FiltersToDaemonsAndExcludesSelf(t *testing.T) {
	// selfPID 4242 is our own `zpool status` invocation; it must be dropped even
	// though zpool matches the daemon regex.
	got := parse([]byte(sample), 4242)

	if len(got) != 3 {
		t.Fatalf("got %d entries, want 3 (smartd, middlewared, zed): %+v", len(got), got)
	}

	wantComm := map[string]bool{"smartd": true, "middlewared": true, "zed": true}
	for _, e := range got {
		if !wantComm[e.Comm] {
			t.Errorf("unexpected entry comm %q", e.Comm)
		}
	}
}

func TestParse_TimestampAndFields(t *testing.T) {
	got := parse([]byte(sample), 0)

	var smart *Entry
	for i := range got {
		if got[i].Comm == "smartd" {
			smart = &got[i]
		}
	}
	if smart == nil {
		t.Fatal("smartd entry not found")
	}
	if want := time.UnixMicro(1718500000000000); !smart.At.Equal(want) {
		t.Errorf("At = %v, want %v", smart.At, want)
	}
	if smart.Unit != "smartd.service" || smart.PID != 811 {
		t.Errorf("unexpected smartd fields: %+v", smart)
	}
}

func TestParse_SelfExclusionByPID(t *testing.T) {
	// With no self PID, the probe's own zpool line is kept.
	if got := parse([]byte(sample), 0); len(got) != 4 {
		t.Fatalf("got %d, want 4 when nothing is self-excluded", len(got))
	}
}

func TestParse_CommFallsBackToSyslogIdentifier(t *testing.T) {
	line := `{"__REALTIME_TIMESTAMP":"1718500002000000","_PID":"55","SYSLOG_IDENTIFIER":"zed","MESSAGE":"scrub_start"}`
	got := parse([]byte(line), 0)
	if len(got) != 1 || got[0].Comm != "zed" {
		t.Fatalf("expected comm to fall back to syslog identifier, got %+v", got)
	}
}

func TestParse_CapturedSmartTestCron(t *testing.T) {
	// On 25.04+ a SMART test is a cron job, so there is no smartd line (#228).
	data, err := os.ReadFile(filepath.Join(captureDir, "smart-test-cron.json"))
	if err != nil {
		t.Fatal(err)
	}
	got := parse(data, 0)
	if len(got) != 11 {
		t.Fatalf("got %d entries, want all 11 cron/middlewared records", len(got))
	}
	var smart *Entry
	for i := range got {
		if got[i].Comm == "sudo" && strings.Contains(got[i].Message, `"disk.smart_test","SHORT"`) {
			smart = &got[i]
		}
	}
	if smart == nil || smart.Unit != "middlewared.service" || smart.PID != 8538 {
		t.Fatalf("middlewared's sudo record of the SMART test not parsed: %+v", smart)
	}
	if want := time.UnixMicro(1792379521451700); !smart.At.Equal(want) {
		t.Errorf("At = %v, want %v", smart.At, want)
	}
}

func TestParse_MicronIsNotCron(t *testing.T) {
	// Why `cron` is anchored: a drive vendor name would otherwise match, and
	// daemonRe is tested against the message, not just unit and comm.
	line := `{"__REALTIME_TIMESTAMP":"1718500007000000","_PID":"800","_COMM":"kernel","MESSAGE":"sdd: Micron_5400 reported no media change"}`
	if got := parse([]byte(line), 0); len(got) != 0 {
		t.Fatalf("Micron matched the cron shape: %+v", got)
	}
}

func TestParse_BinaryMessageDecodesEmpty(t *testing.T) {
	// journald stores non-UTF8 MESSAGE as an array of byte values.
	line := `{"__REALTIME_TIMESTAMP":"1718500002000000","_COMM":"smartd","MESSAGE":[104,105]}`
	got := parse([]byte(line), 0)
	if len(got) != 1 {
		t.Fatalf("got %d, want 1", len(got))
	}
	if got[0].Message != "hi" {
		t.Errorf("byte-array message decoded to %q, want \"hi\"", got[0].Message)
	}
}

// The entries the probe serves for the capture, which core's attribution test
// reads, so core is tested on what the probe sends rather than a re-parse.
func TestParse_CapturedSmartTestCronEntries(t *testing.T) {
	data, err := os.ReadFile(filepath.Join(captureDir, "smart-test-cron.json"))
	if err != nil {
		t.Fatal(err)
	}
	got := parse(data, 0)
	for i := range got {
		got[i].At = got[i].At.UTC()
	}
	out, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	out = append(out, '\n')
	path := filepath.Join(captureDir, "smart-test-cron.entries.json")
	if *update {
		if err := os.WriteFile(path, out, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(out, want) {
		t.Errorf("%s is stale; rerun with -update", path)
	}
}

func TestParse_SmartTestSudoAdmittedWithoutItsUnit(t *testing.T) {
	data, err := os.ReadFile(filepath.Join(captureDir, "smart-test-cron.json"))
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		var r map[string]any
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatal(err)
		}
		if msg, _ := r["MESSAGE"].(string); !strings.Contains(msg, `"disk.smart_test","SHORT"`) {
			continue
		}
		delete(r, "_SYSTEMD_UNIT")
		stripped, _ := json.Marshal(r)
		if got := parse(stripped, 0); len(got) != 1 {
			t.Errorf("sudo record without its unit: got %d entries, want 1 (admitted by `midclt`)", len(got))
		}
		return
	}
	t.Fatal("no SMART-test sudo record in the capture")
}
