package drives

import (
	"os"
	"path/filepath"
	"testing"
)

// fakePartUUIDDir builds udev's symlink layout: by-partuuid/<uuid> → ../../sdX1.
func fakePartUUIDDir(t *testing.T, links map[string]string) {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "by-partuuid")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for uuid, partition := range links {
		target := filepath.Join(root, partition)
		if err := os.WriteFile(target, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(dir, uuid)); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("SPINWATCH_DEV_DISK", root)
}

func TestAliasesByPartUUID(t *testing.T) {
	fakePartUUIDDir(t, map[string]string{
		"d3be3a53-95c4-4005-b41e-85baca541bb2": "sda1",
		"333a0750-6f87-4e5d-ae68-9eaef53a5032": "sdj1",
	})

	aliases, err := AliasesByPartUUID()
	if err != nil {
		t.Fatalf("AliasesByPartUUID: %v", err)
	}
	// Keyed by the path zpool prints, and folded to the whole disk, because
	// that is what a drive record exists at.
	want := "/dev/disk/by-partuuid/d3be3a53-95c4-4005-b41e-85baca541bb2"
	if got := aliases[want]; got != "/dev/sda" {
		t.Errorf("aliases[%q] = %q, want /dev/sda", want, got)
	}
	if len(aliases) != 2 {
		t.Errorf("got %d aliases, want 2: %v", len(aliases), aliases)
	}
}

// A host with no partitions is not an error: an empty map means "nothing to
// alias", which is what ResolveMemberPath already handles.
func TestAliasesByPartUUID_MissingDirectory(t *testing.T) {
	t.Setenv("SPINWATCH_DEV_DISK", filepath.Join(t.TempDir(), "absent"))
	aliases, err := AliasesByPartUUID()
	if err != nil {
		t.Fatalf("want no error for an absent directory, got %v", err)
	}
	if len(aliases) != 0 {
		t.Errorf("aliases = %v, want empty", aliases)
	}
}

// The snapshot is what outlives the drive, so a dangling link contributes
// nothing rather than a path that resolves to itself.
func TestAliasesByPartUUID_SkipsDanglingLinks(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "by-partuuid")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "gone1"), filepath.Join(dir, "dead-uuid")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SPINWATCH_DEV_DISK", root)

	aliases, err := AliasesByPartUUID()
	if err != nil {
		t.Fatalf("AliasesByPartUUID: %v", err)
	}
	if len(aliases) != 0 {
		t.Errorf("aliases = %v, want empty", aliases)
	}
}
