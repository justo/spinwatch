package journal

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func journalFixture(t *testing.T, name string) []byte {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "journalctl", name))
	if err != nil {
		t.Fatalf("reading fixture %s: %v", name, err)
	}
	return body
}

func TestParse_WakeWindowFixture(t *testing.T) {
	const probePID = 1
	entries := parse(journalFixture(t, "wake-window.jsonl"), probePID)

	var comms []string
	for _, entry := range entries {
		comms = append(comms, entry.Comm)
	}
	// smartd twice, middlewared, zed. sshd and chronyd are filtered out, and
	// the probe's own record is excluded by PID so our reads are never blamed
	// for the wake we are explaining.
	want := []string{"smartd", "smartd", "middlewared", "zed"}
	if len(entries) != len(want) {
		t.Fatalf("selected %v, want %v", comms, want)
	}
	for i, comm := range want {
		if entries[i].Comm != comm {
			t.Errorf("entry %d comm = %q, want %q", i, entries[i].Comm, comm)
		}
	}

	first := entries[0]
	if first.Unit != "smartd.service" || first.PID != 2841 {
		t.Errorf("unit/pid = %q/%d", first.Unit, first.PID)
	}
	// __REALTIME_TIMESTAMP is microseconds since the epoch. Reading it as
	// anything else puts every entry outside the correlation window.
	if got := first.At.UTC(); !got.Equal(time.UnixMicro(1789084320145233).UTC()) {
		t.Errorf("at = %s", got)
	}
	if first.Message != "Device: /dev/sdb [SAT], opened" {
		t.Errorf("message = %q", first.Message)
	}
}

func TestParse_BinaryAndDegradedFixture(t *testing.T) {
	entries := parse(journalFixture(t, "binary-message.jsonl"), 0)
	if len(entries) != 3 {
		t.Fatalf("got %d entries, want 3: %+v", len(entries), entries)
	}

	// journald stores MESSAGE as an array of byte values when the original was
	// not valid UTF-8. It still selects on its unit, so the entry survives with
	// the bytes decoded as best they can be.
	if entries[0].Unit != "middlewared.service" {
		t.Errorf("binary-message entry unit = %q", entries[0].Unit)
	}

	// No _COMM: SYSLOG_IDENTIFIER is the only name, and is also what the daemon
	// filter matched on.
	if entries[1].Comm != "zettarepl" {
		t.Errorf("identifier fallback = %q", entries[1].Comm)
	}

	// An unparseable timestamp and PID degrade to zero values rather than
	// dropping the record — the message is still evidence.
	if !entries[2].At.IsZero() || entries[2].PID != 0 {
		t.Errorf("degraded record = %+v", entries[2])
	}
}
