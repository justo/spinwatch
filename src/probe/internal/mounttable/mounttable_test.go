package mounttable

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func parse(t *testing.T, info string) []Mount {
	t.Helper()
	mounts, err := Parse(strings.NewReader(info))
	if err != nil {
		t.Fatal(err)
	}
	return mounts
}

func TestParseUnescapesPathsAndSkipsGarbage(t *testing.T) {
	mounts := parse(t, ""+
		"36 25 0:32 / /mnt/pool1 ro,relatime shared:1 - zfs pool1 rw,xattr,posixacl\n"+
		"37 36 0:33 / /mnt/pool1/my\\040files ro,relatime shared:2 - zfs pool1/my\\040files rw,xattr\n"+
		"garbage\n"+
		"x 25 0:34 / /dev rw - devtmpfs udev rw\n")
	want := []Mount{
		{ID: 36, Parent: 25, Device: "0:32", Root: "/", Mountpoint: "/mnt/pool1", FSType: "zfs", Source: "pool1"},
		{ID: 37, Parent: 36, Device: "0:33", Root: "/", Mountpoint: "/mnt/pool1/my files", FSType: "zfs", Source: "pool1/my files"},
	}
	if !reflect.DeepEqual(mounts, want) {
		t.Errorf("Parse = %+v, want %+v", mounts, want)
	}
}

// Two datasets sharing a mountpoint (after a pool migration, say) are both
// mounted; only the one on top is reachable, so only it is listed.
func TestVisibleListsTheTopOfAStack(t *testing.T) {
	mounts := parse(t, ""+
		"63 35 0:54 / /mnt/pool1 rw - zfs pool1 rw\n"+
		"70 63 0:60 / /mnt/pool1/apps rw - zfs pool1/apps rw\n"+
		"71 70 0:61 / /mnt/pool1/apps rw - zfs pool2/apps rw\n")
	want := map[string]string{"/mnt/pool1": "pool1", "/mnt/pool1/apps": "pool2/apps"}
	if got := Visible(mounts, "zfs"); !reflect.DeepEqual(got, want) {
		t.Errorf("Visible = %v, want %v", got, want)
	}
}

func TestVisibleDropsADatasetCoveredByAnotherFilesystem(t *testing.T) {
	mounts := parse(t, ""+
		"63 35 0:54 / /mnt/pool1 rw - zfs pool1 rw\n"+
		"64 63 0:20 / /mnt/pool1 rw - tmpfs tmpfs rw\n")
	if got := Visible(mounts, "zfs"); len(got) != 0 {
		t.Errorf("Visible = %v, want nothing: the dataset is hidden under a tmpfs", got)
	}
}

// The lower dataset's children stay mounted on it, and are hidden with it.
func TestVisibleDropsMountsUnderACoveredParent(t *testing.T) {
	mounts := parse(t, ""+
		"63 35 0:54 / /mnt/.ix-apps rw - zfs pool1/ix-apps rw\n"+
		"64 63 0:55 / /mnt/.ix-apps/app_mounts/foo rw - zfs pool1/ix-apps/app_mounts/foo rw\n"+
		"70 63 0:60 / /mnt/.ix-apps rw - zfs pool2/ix-apps rw\n"+
		"71 70 0:61 / /mnt/.ix-apps/docker rw - zfs pool2/ix-apps/docker rw\n")
	want := map[string]string{"/mnt/.ix-apps": "pool2/ix-apps", "/mnt/.ix-apps/docker": "pool2/ix-apps/docker"}
	if got := Visible(mounts, "zfs"); !reflect.DeepEqual(got, want) {
		t.Errorf("Visible = %v, want %v", got, want)
	}
}

// A namespace root can name itself as parent; that must not read as a stack.
func TestVisibleSelfParentedRootIsNotCovered(t *testing.T) {
	mounts := parse(t, ""+
		"29 29 0:26 / / ro - zfs boot-pool/ROOT rw\n"+
		"63 29 0:54 / /mnt/pool1 rw - zfs pool1 rw\n")
	want := map[string]string{"/": "boot-pool/ROOT", "/mnt/pool1": "pool1"}
	if got := Visible(mounts, "zfs"); !reflect.DeepEqual(got, want) {
		t.Errorf("Visible = %v, want %v", got, want)
	}
}

// The rig's binfmt_misc is a real stack: systemd's autofs trigger with the
// filesystem mounted on top of it at the same path.
func TestVisibleOnACapturedStack(t *testing.T) {
	mounts, err := Read(filepath.Join("..", "..", "test", "hostsim", "testdata", "mountinfo", "25.10.7.txt"))
	if err != nil {
		t.Fatal(err)
	}
	const path = "/proc/sys/fs/binfmt_misc"
	if source, found := Visible(mounts, "autofs")[path]; found {
		t.Errorf("autofs at %s = %q, want absent: binfmt_misc is mounted over it", path, source)
	}
	if got := Visible(mounts, "binfmt_misc")[path]; got != "binfmt_misc" {
		t.Errorf("binfmt_misc at %s = %q, want binfmt_misc", path, got)
	}
}

func TestVisibleMountsPreservesTheTopRoot(t *testing.T) {
	mounts := parse(t, ""+
		"63 35 0:54 / /mnt/pool1 rw - zfs pool1 rw\n"+
		"80 35 0:54 /other /mnt/a rw - zfs pool1 rw\n"+
		"81 80 0:54 /my\\040files /mnt/a rw - zfs pool1 rw\n")
	got := VisibleMounts(mounts, "zfs")
	if len(got) != 2 || got["/mnt/a"].ID != 81 || got["/mnt/a"].Root != "/my files" {
		t.Errorf("VisibleMounts = %v, want the visible subdirectory root", got)
	}
}
