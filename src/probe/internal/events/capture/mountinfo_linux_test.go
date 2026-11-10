//go:build linux

package capture

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A test can mount tmpfs but not ZFS, and 30s waits do not belong in CI.
const (
	testPollInterval = 300 * time.Millisecond
	testFSType       = "tmpfs"
)

// --- digest ---

func TestMountinfoDigestTracksWatchedFilesystemsAndNestedMounts(t *testing.T) {
	const (
		tank    = "36 25 0:32 / /mnt/tank rw,relatime shared:1 - zfs tank rw,xattr,posixacl"
		shared  = "37 25 0:33 / /mnt/tank/shared rw,relatime shared:2 - zfs tank/shared rw,xattr,posixacl"
		overlay = "99 25 0:99 / /var/lib/docker/overlay2/abc/merged rw,relatime - overlay overlay rw,lowerdir=/x"
		nfs     = "88 25 0:88 / /mnt/remote rw,relatime - nfs4 mynas:/export rw,vers=4.2"
	)
	digest := func(lines ...string) uint64 {
		t.Helper()
		path := filepath.Join(t.TempDir(), "mountinfo")
		if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		return mountinfoDigest(f, "zfs")
	}

	base := digest(tank, overlay)
	if got := digest(tank, overlay, nfs); got != base {
		t.Error("an NFS mount changed the digest; unrelated mounts should not count")
	}
	if got := digest(tank); got != base {
		t.Error("dropping the overlay line changed the digest; unrelated mounts should not count")
	}
	if got := digest(tank, shared, overlay); got == base {
		t.Error("mounting a dataset did not change the digest")
	}
	if got := digest(overlay); got == base {
		t.Error("unmounting every dataset did not change the digest")
	}
	for _, nested := range []string{
		"88 36 0:88 / /mnt/tank/covered rw - tmpfs tmpfs rw",
		"88 36 0:88 / /mnt/tank rw - tmpfs tmpfs rw",
	} {
		if got := digest(tank, overlay, nested); got == base {
			t.Error("a covering mount did not change the digest")
		}
	}
	if got := digest(tank, "88 25 0:88 / /mnt/tankard rw - tmpfs tmpfs rw"); got != base {
		t.Error("a path prefix collision changed the digest")
	}

}

func TestIsFSType(t *testing.T) {
	tests := []struct {
		name string
		line string
		want bool
	}{
		{"zfs mount", "36 25 0:32 / /mnt/tank rw - zfs tank rw,xattr", true},
		{"other type", "36 25 0:32 / /mnt/tank rw - zfs2 tank rw,xattr", false},
		{"type is a prefix of the source", "99 25 0:99 / /srv rw - nfs4 zfsbox:/x rw", false},
		{"no separator", "garbage line without a separator", false},
		{"mountpoint contains the type", "36 25 0:32 / /mnt/zfs rw - tmpfs tmpfs rw", false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := isFSType([]byte(tc.line), "zfs"); got != tc.want {
				t.Errorf("isFSType(%q, \"zfs\") = %v, want %v", tc.line, got, tc.want)
			}
		})
	}
}

// --- watcher ---

// TestWatchMountinfoSignalsOnMountChange drives the watcher with real mounts:
// POLLPRI cannot be produced by a regular file. Skips without CAP_SYS_ADMIN.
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
		deadline := 2*testPollInterval + 4*mountSettle // interval + settle, doubled
		select {
		case <-ch:
		case <-time.After(deadline):
			t.Fatalf("no signal within %s of %s", deadline, what)
		}
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ch := watchMountinfo(ctx, "/proc/self/mountinfo", testPollInterval, testFSType, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if ch == nil {
		t.Fatal("watchMountinfo returned nil — /proc/self/mountinfo unreadable")
	}

	toggle()
	expectSignal(ch, "an unmount")

	toggle()
	expectSignal(ch, "a second mount")

	// A watcher reporting every poll tick would rediscover forever.
	select {
	case <-ch:
		t.Error("signalled with no mount-table change")
	case <-time.After(testPollInterval + 2*mountSettle):
	}
}
