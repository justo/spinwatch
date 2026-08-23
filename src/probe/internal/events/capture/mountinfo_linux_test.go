//go:build linux

package capture

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestWatchMountinfoSignalsOnMountChange drives the watcher with real tmpfs
// mounts. Nothing short of a real mount exercises it: POLLPRI on
// /proc/self/mountinfo cannot be produced by a regular file, and a watcher
// that stopped re-reading the table would still pass a test that only checked
// the first change. Needs CAP_SYS_ADMIN, so it skips on an unprivileged runner.
func TestWatchMountinfoSignalsOnMountChange(t *testing.T) {
	dir := t.TempDir()
	if err := unix.Mount("tmpfs", dir, "tmpfs", 0, ""); err != nil {
		t.Skipf("cannot mount tmpfs (need CAP_SYS_ADMIN): %v", err)
	}
	mounted := true
	t.Cleanup(func() {
		if mounted {
			if err := unix.Unmount(dir, 0); err != nil {
				t.Errorf("unmount %s: %v", dir, err)
			}
		}
	})
	toggle := func() {
		t.Helper()
		var err error
		if mounted {
			err = unix.Unmount(dir, 0)
		} else {
			err = unix.Mount("tmpfs", dir, "tmpfs", 0, "")
		}
		if err != nil {
			t.Fatalf("changing the mount table: %v", err)
		}
		mounted = !mounted
	}
	expectSignal := func(ch <-chan struct{}, what string) {
		t.Helper()
		// Worst case is a full poll interval plus the settle window.
		deadline := 2*mountPollTimeoutMS*time.Millisecond + 4*mountSettle
		select {
		case <-ch:
		case <-time.After(deadline):
			t.Fatalf("no signal within %s of %s", deadline, what)
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch := watchMountinfo(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if ch == nil {
		t.Fatal("watchMountinfo returned nil — /proc/self/mountinfo unreadable")
	}

	toggle()
	expectSignal(ch, "an unmount")

	toggle()
	expectSignal(ch, "a second mount")

	// A settled table must go quiet: a watcher that reported every poll tick
	// would rediscover datasets forever.
	select {
	case <-ch:
		t.Error("signalled with no mount-table change")
	case <-time.After(mountPollTimeoutMS*time.Millisecond + 2*mountSettle):
	}
}
