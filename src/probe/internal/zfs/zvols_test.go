package zfs

import (
	"os"
	"path/filepath"
	"testing"
)

// The layout is the udev rule's (`SYMLINK+="zvol/%c"`, %c being zvol_id's dataset name), not a capture.
func zvolTree(t *testing.T, links ...string) string {
	t.Helper()
	root := t.TempDir()
	for _, link := range links {
		path := filepath.Join(root, link)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink("../../zd0", path); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestHasZvols(t *testing.T) {
	root := zvolTree(t, "tank/vms/disk0", "tank/vms/disk0-part1", "pool2/lun0")
	if err := os.MkdirAll(filepath.Join(root, "empty"), 0o755); err != nil {
		t.Fatal(err)
	}
	cases := map[string]bool{"tank": true, "pool2": true, "empty": false, "missing": false}
	for pool, want := range cases {
		got, err := HasZvols(root, pool)
		if err != nil {
			t.Fatalf("%s: %v", pool, err)
		}
		if got != want {
			t.Errorf("HasZvols(%s) = %v, want %v", pool, got, want)
		}
	}
}

func TestHasZvolsNoRoot(t *testing.T) {
	got, err := HasZvols(filepath.Join(t.TempDir(), "absent"), "tank")
	if err != nil || got {
		t.Errorf("no /dev/zvol: got %v, %v; want false, nil", got, err)
	}
}

func TestHasZvolsUnreadable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root reads a 000 directory")
	}
	root := zvolTree(t, "tank/vms/disk0")
	if err := os.Chmod(filepath.Join(root, "tank"), 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(filepath.Join(root, "tank"), 0o755) })
	if _, err := HasZvols(root, "tank"); err == nil {
		t.Error("an unreadable pool directory must be an error, not \"no zvols\"")
	}
}
