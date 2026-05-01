package fatrace_test

import (
	"testing"
	"time"

	"github.com/justo/spinwatch/fatrace-sidecar/internal/fatrace"
)

func TestParse(t *testing.T) {
	cases := []struct {
		line    string
		ok      bool
		process string
		pid     int
		path    string
	}{
		// php-fpm is the process inside a Nextcloud container; container attribution
		// resolves the container name separately via /proc/{pid}/cgroup
		{"php-fpm(4821):WRITE /mnt/tank/nextcloud/data/admin/files/budget.xlsx", true, "php-fpm", 4821, "/mnt/tank/nextcloud/data/admin/files/budget.xlsx"},
		// rsync replication task running outside any container
		{"rsync(123):W /mnt/tank/backups/snapshot-2024-04-25.tar", true, "rsync", 123, "/mnt/tank/backups/snapshot-2024-04-25.tar"},
		// smbd serving a file to a Windows client over SMB
		{"smbd(7742):WRITE /mnt/tank/documents/report.docx", true, "smbd", 7742, "/mnt/tank/documents/report.docx"},
		// Non-matching lines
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

	// Nextcloud php-fpm wrote 1s ago — within the 2s attribution window
	buf.Add(fatrace.Event{Process: "php-fpm", PID: 1, Path: "/mnt/tank/nextcloud/data/admin/files/photo.jpg", At: now.Add(-1 * time.Second)})
	// rsync wrote 10s ago — outside the attribution window entirely
	buf.Add(fatrace.Event{Process: "rsync", PID: 2, Path: "/mnt/tank/backups/daily.tar", At: now.Add(-10 * time.Second)})
	// syncthing wrote 3s ago — just outside the 2s window, should not be attributed
	buf.Add(fatrace.Event{Process: "syncthing", PID: 3, Path: "/mnt/tank/sync/notes/todo.md", At: now.Add(-3 * time.Second)})

	results := buf.Query(now, 2*time.Second, []string{"/mnt/tank"})
	if len(results) != 1 || results[0].Process != "php-fpm" {
		t.Errorf("expected php-fpm only, got %+v", results)
	}
}

func TestBufferQueryOutsideWindow(t *testing.T) {
	buf := fatrace.NewBuffer(100)
	now := time.Now()
	// smbd wrote 60s before the wake — stale, should not be attributed
	buf.Add(fatrace.Event{Process: "smbd", PID: 1, Path: "/mnt/tank/documents/old.docx", At: now.Add(-60 * time.Second)})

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
