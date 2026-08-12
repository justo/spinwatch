package logfile_test

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/logfile"
)

func TestOpen_CreatesFile(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "test.log")

	rw, err := logfile.Open(p, 1024, 2)
	if err != nil {
		t.Fatal(err)
	}
	defer rw.Close()

	if _, err := os.Stat(p); err != nil {
		t.Fatalf("expected file to exist: %v", err)
	}
}

func TestWrite_AppendsContent(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "test.log")

	rw, _ := logfile.Open(p, 1024, 2)
	defer rw.Close()

	rw.Write([]byte("line1\n"))
	rw.Write([]byte("line2\n"))

	data, _ := os.ReadFile(p)
	if got := string(data); got != "line1\nline2\n" {
		t.Fatalf("unexpected content: %q", got)
	}
}

func TestRotation_CreatesBackup(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "test.log")

	// maxBytes=10 so a single write of 11 bytes triggers rotation.
	rw, _ := logfile.Open(p, 10, 3)
	defer rw.Close()

	rw.Write([]byte("12345678901\n")) // 12 bytes → triggers rotate after write

	if _, err := os.Stat(p + ".1"); err != nil {
		t.Fatalf("expected backup file %s.1 to exist: %v", p, err)
	}
	// Current file should be fresh (empty or contain only post-rotation writes).
	info, _ := os.Stat(p)
	if info.Size() != 0 {
		data, _ := os.ReadFile(p)
		t.Logf("current file content: %q", data)
	}
}

func TestRotation_BackupChain(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "test.log")

	rw, _ := logfile.Open(p, 10, 3)
	defer rw.Close()

	// Each write triggers a rotation.
	for i := 0; i < 4; i++ {
		rw.Write([]byte("12345678901\n"))
	}

	// Should have p, p.1, p.2, p.3 — no p.4.
	for i := 1; i <= 3; i++ {
		if _, err := os.Stat(fmt.Sprintf("%s.%d", p, i)); err != nil {
			t.Errorf("expected backup %s.%d to exist: %v", p, i, err)
		}
	}
	if _, err := os.Stat(fmt.Sprintf("%s.4", p)); err == nil {
		t.Errorf("did not expect %s.4 to exist", p)
	}
}

func TestRotation_OldestBackupDeleted(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "test.log")

	rw, _ := logfile.Open(p, 10, 2) // only 2 backups
	defer rw.Close()

	// "first_batch\n" is 12 bytes > maxBytes=10, so it triggers rotation 1.
	// After this: p.1 = "first_batch\n", p = fresh.
	rw.Write([]byte("first_batch\n"))

	// Rotation 2: p.2 = "first_batch\n", p.1 = "12345678901\n", p = fresh.
	rw.Write([]byte("12345678901\n"))

	data2, err := os.ReadFile(p + ".2")
	if err != nil {
		t.Fatalf("expected %s.2: %v", p, err)
	}
	if !strings.Contains(string(data2), "first_batch") {
		t.Errorf("expected first_batch in .2, got %q", data2)
	}

	// Rotation 3: .2 (first_batch) is deleted, old .1 → .2, p → .1.
	rw.Write([]byte("12345678901\n"))

	data2After, _ := os.ReadFile(p + ".2")
	if strings.Contains(string(data2After), "first_batch") {
		t.Errorf("expected first_batch to be gone from .2 after third rotation")
	}
	if _, err := os.Stat(p + ".3"); err == nil {
		t.Errorf("did not expect %s.3 to exist (maxBackups=2)", p)
	}
}

func TestConcurrentWrites(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "concurrent.log")

	rw, _ := logfile.Open(p, 1<<20, 3)
	defer rw.Close()

	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				rw.Write([]byte(fmt.Sprintf("goroutine %d line %d\n", n, j)))
			}
		}(i)
	}
	wg.Wait()
}
