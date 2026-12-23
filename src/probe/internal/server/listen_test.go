package server

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

// The file mode is the socket's only access control, and test/live, which also
// checks it, needs a NAS.
func TestListenPrivateSocketIsOwnerOnly(t *testing.T) {
	dir := t.TempDir()
	socketPath := filepath.Join(dir, "probe.sock")
	stale := filepath.Join(dir, stagingPrefix+"stale")
	if err := os.Mkdir(stale, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(socketPath, nil, 0o666); err != nil {
		t.Fatal(err)
	}

	listener, err := listenPrivate(socketPath)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()

	info, err := os.Lstat(socketPath)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode() != os.ModeSocket|0o600 {
		t.Errorf("mode = %v, want a 0600 socket", info.Mode())
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Errorf("staging left behind: %v", entries)
	}
	conn, err := net.Dial("unix", socketPath)
	if err != nil {
		t.Fatalf("published socket does not accept: %v", err)
	}
	conn.Close()
}

func TestListenPrivateFailureLeavesNothingBehind(t *testing.T) {
	dir := t.TempDir()
	// A directory at the published path makes the final rename fail.
	socketPath := filepath.Join(dir, "probe.sock")
	if err := os.Mkdir(socketPath, 0o755); err != nil {
		t.Fatal(err)
	}
	if listener, err := listenPrivate(socketPath); err == nil {
		listener.Close()
		t.Fatal("published over a directory")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Errorf("a failed bind left a reachable socket behind: %v", entries)
	}
	if _, err := listenPrivate(filepath.Join(dir, "missing", "probe.sock")); err == nil {
		t.Error("bound under a missing directory")
	}
}
