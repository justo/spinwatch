package fatrace_test

import (
	"testing"
	"time"

	"github.com/justo/spinwatch/internal/fatrace"
)

func TestParse(t *testing.T) {
	cases := []struct {
		line    string
		ok      bool
		process string
		pid     int
		path    string
	}{
		{"plexmediaserver(4821):WRITE /mnt/tank/Media/file.mkv", true, "plexmediaserver", 4821, "/mnt/tank/Media/file.mkv"},
		{"rsync(123):W /mnt/artemis/data", true, "rsync", 123, "/mnt/artemis/data"},
		{"not a valid line", false, "", 0, ""},
		{"", false, "", 0, ""},
	}
	for _, c := range cases {
		e, ok := fatrace.Parse(c.line)
		if ok != c.ok {
			t.Errorf("Parse(%q) ok=%v want %v", c.line, ok, c.ok)
			continue
		}
		if !ok {
			continue
		}
		if e.Process != c.process || e.PID != c.pid || e.Path != c.path {
			t.Errorf("Parse(%q) = {%s %d %s}, want {%s %d %s}",
				c.line, e.Process, e.PID, e.Path, c.process, c.pid, c.path)
		}
	}
}

func TestBufferQuery(t *testing.T) {
	buf := fatrace.NewBuffer(100)
	now := time.Now()

	buf.Add(fatrace.Event{Process: "plex", PID: 1, Path: "/mnt/tank/file.mkv", At: now.Add(-1 * time.Second)})
	buf.Add(fatrace.Event{Process: "rsync", PID: 2, Path: "/mnt/artemis/backup", At: now.Add(-10 * time.Second)})
	buf.Add(fatrace.Event{Process: "transmission", PID: 3, Path: "/mnt/tank/downloads/foo.torrent", At: now.Add(-3 * time.Second)})

	results := buf.Query(now, 2*time.Second, []string{"/mnt/tank"})
	if len(results) != 1 || results[0].Process != "plex" {
		t.Errorf("expected plex only, got %+v", results)
	}
}

func TestBufferQueryOutsideWindow(t *testing.T) {
	buf := fatrace.NewBuffer(100)
	now := time.Now()
	buf.Add(fatrace.Event{Process: "plex", PID: 1, Path: "/mnt/tank/file.mkv", At: now.Add(-60 * time.Second)})

	results := buf.Query(now, 5*time.Second, []string{"/mnt/tank"})
	if len(results) != 0 {
		t.Errorf("expected no results outside window, got %d", len(results))
	}
}

func TestBufferWrap(t *testing.T) {
	buf := fatrace.NewBuffer(3)
	now := time.Now()
	for i := 0; i < 5; i++ {
		buf.Add(fatrace.Event{Process: "p", PID: i, Path: "/mnt/tank/f", At: now})
	}
	results := buf.Query(now, time.Second, []string{"/mnt/tank"})
	if len(results) != 3 {
		t.Errorf("expected 3 results after wrap, got %d", len(results))
	}
}
