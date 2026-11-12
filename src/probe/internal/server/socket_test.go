package server

import (
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func listenAt(t *testing.T, gid int) os.FileInfo {
	t.Helper()
	path := filepath.Join(t.TempDir(), "probe.sock")
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	srv := New(Config{Log: discardLog, SocketGID: gid})
	go func() { _ = srv.ListenAndServe(ctx, path) }()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if info, err := os.Stat(path); err == nil && info.Mode().Perm() != 0o755 && info.Mode().Perm() != 0o777 {
			// Chmod lands just after the socket appears.
			time.Sleep(20 * time.Millisecond)
			info, _ = os.Stat(path)
			return info
		}
	}
	t.Fatal("socket never appeared")
	return nil
}

func TestSocketIsOwnerOnlyByDefault(t *testing.T) {
	if got := listenAt(t, 0).Mode().Perm(); got != 0o600 {
		t.Fatalf("mode = %o, want 600", got)
	}
}

// #481: a non-root core connects through the group, and nobody else can.
func TestSocketGIDHandsTheSocketToThatGroup(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("chown to another group needs root")
	}
	info := listenAt(t, 568)
	if got := info.Mode().Perm(); got != 0o660 {
		t.Fatalf("mode = %o, want 660", got)
	}
	if gid := info.Sys().(*syscall.Stat_t).Gid; gid != 568 {
		t.Fatalf("gid = %d, want 568", gid)
	}
}
