package capture

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

func mountinfoCapture(t *testing.T, name string) []mounttable.Mount {
	t.Helper()
	mounts, err := mounttable.Read(filepath.Join("..", "..", "..", "test", "hostsim", "testdata", "mountinfo", name))
	if err != nil {
		t.Fatalf("read capture: %v", err)
	}
	return mounts
}

func legacyMount(id uint64) eventMount {
	return eventMount{key: mountKey{id: id}, legacy: func() (uint64, bool) { return id, true }}
}

func uniqueMount(unique, legacy uint64) eventMount {
	return eventMount{key: mountKey{id: unique, unique: true}, legacy: func() (uint64, bool) { return legacy, true }}
}

// newCaptureHostPaths serves the container capture for pid 4242 and the host
// capture for pid 1; any other pid has exited.
func newCaptureHostPaths(t *testing.T) (*hostPaths, map[string][]hostMount, *int) {
	t.Helper()
	container := mountinfoCapture(t, "25.10.7-container.txt")
	host := mountinfoCapture(t, "25.10.7.txt")
	reads := 0
	h := &hostPaths{
		readMounts: func(pid int) ([]mounttable.Mount, error) {
			reads++
			switch pid {
			case 4242:
				return container, nil
			case 1:
				return host, nil
			}
			return nil, errors.New("no such process")
		},
		byMount: make(map[mountKey]mountRef),
	}
	table := mounttable.Visible(host, "zfs")
	return h, hostMountpoints(host, table, sortedMountpoints(table), "zfs"), &reads
}

func TestTranslatePlacesContainerPathsOnTheHost(t *testing.T) {
	cases := []struct {
		name  string
		mntID uint64
		raw   string
		want  string
	}{
		{"dataset bound whole", 746, "/x/privtest-ctr.txt", "/mnt/pool1/privtest-ctr.txt"},
		{"child dataset under the bind", 747, "/x/foobar/a.txt", "/mnt/pool1/foobar/a.txt"},
		{"subdirectory bound", 748, "/y/b.txt", "/mnt/pool1/sw454dir/b.txt"},
		{"the mountpoint itself", 746, "/x", "/mnt/pool1"},
		{"docker's own file bind", 749, "/etc/resolv.conf",
			"/mnt/.ix-apps/docker/containers/53bff304ba96e2c4a7f540e9bc134a83d0fd52823a86c27820b0402810fe8393/resolv.conf"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, byDataset, _ := newCaptureHostPaths(t)
			got, ok := h.translate(4242, legacyMount(tc.mntID), tc.raw, byDataset, "zfs")
			if !ok || got != tc.want {
				t.Errorf("translate(%q) = %q, %v; want %q", tc.raw, got, ok, tc.want)
			}
		})
	}
}

func TestTranslateLeavesHostPathsAlone(t *testing.T) {
	h, byDataset, _ := newCaptureHostPaths(t)
	got, ok := h.translate(1, legacyMount(63), "/mnt/pool1/privtest-host.txt", byDataset, "zfs")
	if !ok || got != "/mnt/pool1/privtest-host.txt" {
		t.Errorf("host path = %q, %v; want it unchanged", got, ok)
	}
}

func TestTranslateServesAKnownMountAfterTheWriterExits(t *testing.T) {
	h, byDataset, _ := newCaptureHostPaths(t)
	h.translate(4242, uniqueMount(1000, 746), "/x/first.txt", byDataset, "zfs")
	got, ok := h.translate(9999, uniqueMount(1000, 746), "/x/second.txt", byDataset, "zfs")
	if !ok || got != "/mnt/pool1/second.txt" {
		t.Errorf("exited writer on a seen mount = %q, %v; want /mnt/pool1/second.txt", got, ok)
	}
}

func TestTranslateKeepsTheRawPathWhenItCannotPlaceIt(t *testing.T) {
	cases := []struct {
		name  string
		pid   int
		mntID uint64
		raw   string
	}{
		{"writer exited before its mount was seen", 9999, 746, "/x/a.txt"},
		{"another pid namespace", 0, 746, "/x/a.txt"},
		{"not a zfs mount", 4242, 740, "/dev/null"},
		{"mount id not in the writer's table", 4242, 1, "/x/a.txt"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h, byDataset, _ := newCaptureHostPaths(t)
			if got, ok := h.translate(tc.pid, legacyMount(tc.mntID), tc.raw, byDataset, "zfs"); ok || got != tc.raw {
				t.Errorf("translate = %q, %v; want %q unplaced", got, ok, tc.raw)
			}
		})
	}
}

func TestTranslateNeedsTheDatasetMountedOnTheHost(t *testing.T) {
	h, byDataset, _ := newCaptureHostPaths(t)
	delete(byDataset, "pool1")
	if got, ok := h.translate(4242, legacyMount(746), "/x/a.txt", byDataset, "zfs"); ok || got != "/x/a.txt" {
		t.Errorf("translate = %q, %v; want the raw path while pool1 is unmounted", got, ok)
	}
}

// Even unique mount entries must be refreshed when their path no longer fits.
func TestTranslateRereadsAMismatchedMount(t *testing.T) {
	h, byDataset, reads := newCaptureHostPaths(t)
	mnt := uniqueMount(1000, 746)
	h.translate(4242, mnt, "/x/a.txt", byDataset, "zfs")
	h.translate(4242, mnt, "/x/b.txt", byDataset, "zfs")
	if *reads != 1 {
		t.Fatalf("reads = %d, want 1", *reads)
	}
	h.byMount[mnt.key] = mountRef{mountpoint: "/elsewhere", root: "/", source: "pool1"}
	if got, _ := h.translate(4242, mnt, "/x/d.txt", byDataset, "zfs"); got != "/mnt/pool1/d.txt" {
		t.Errorf("mismatched entry = %q", got)
	}
	if *reads != 2 {
		t.Errorf("reads = %d, want 2", *reads)
	}
}

func TestHostMountpointsPrefersTheShortestPath(t *testing.T) {
	host := mountinfoCapture(t, "25.10.7.txt")
	table := mounttable.Visible(host, "zfs")
	got := hostMountpoints(host, table, sortedMountpoints(table), "zfs")
	if got["pool1/.system/cores"][0].Mountpoint != "/var/db/system/cores" || got["pool1"][0].Mountpoint != "/mnt/pool1" {
		t.Errorf("hostMountpoints = %v", got)
	}
}

// A unique id is never reused; a reused legacy id
// under a new unique id is read afresh.
func TestTranslateCachesUniqueIDs(t *testing.T) {
	h, byDataset, reads := newCaptureHostPaths(t)
	h.translate(4242, uniqueMount(1<<31+5, 746), "/x/a.txt", byDataset, "zfs")
	if got, ok := h.translate(9999, uniqueMount(1<<31+5, 746), "/x/b.txt", byDataset, "zfs"); !ok || got != "/mnt/pool1/b.txt" {
		t.Errorf("cached unique id = %q, %v; want /mnt/pool1/b.txt", got, ok)
	}
	h.translate(4242, uniqueMount(1<<31+9, 746), "/x/c.txt", byDataset, "zfs")
	if *reads != 2 {
		t.Errorf("reads = %d, want 2: one per unique id", *reads)
	}
}

func TestTranslateDoesNotReuseLegacyMountIdentity(t *testing.T) {
	h, byDataset, _ := newCaptureHostPaths(t)
	h.translate(4242, legacyMount(746), "/x/first.txt", byDataset, "zfs")
	h.readMounts = func(int) ([]mounttable.Mount, error) {
		return []mounttable.Mount{{ID: 746, Mountpoint: "/x", Root: "/sw454dir", Source: "pool1", FSType: "zfs"}}, nil
	}
	got, ok := h.translate(4243, legacyMount(746), "/x/second.txt", byDataset, "zfs")
	if !ok || got != "/mnt/pool1/sw454dir/second.txt" {
		t.Fatalf("reused legacy mount translated to %q, %v", got, ok)
	}
}

func TestTranslateAvoidsHostPathsCoveredByNestedMounts(t *testing.T) {
	for _, tc := range []struct{ name, fsType, source, root string }{
		{"other dataset", "zfs", "other", "/"},
		{"other filesystem", "tmpfs", "tmpfs", "/"},
		{"same dataset different root", "zfs", "pool1", "/other"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mounts, err := mounttable.Parse(strings.NewReader(
				"63 35 0:54 / /mnt/pool1 rw - zfs pool1 rw\n" +
					"80 35 0:54 / /srv rw - zfs pool1 rw\n" +
					"81 80 0:99 " + tc.root + " /srv/sw454dir rw - " + tc.fsType + " " + tc.source + " rw\n"))
			if err != nil {
				t.Fatal(err)
			}
			table := mounttable.Visible(mounts, "zfs")
			h, _, _ := newCaptureHostPaths(t)
			byDataset := hostMountpoints(mounts, table, []string{"/srv", "/mnt/pool1"}, "zfs")
			got, ok := h.translate(4242, legacyMount(748), "/y/file.txt", byDataset, "zfs")
			if !ok || got != "/mnt/pool1/sw454dir/file.txt" {
				t.Fatalf("covered alias translated to %q, %v", got, ok)
			}
			onlyCovered := hostMountpoints(mounts, table, []string{"/srv"}, "zfs")
			if got, ok := h.translate(4242, legacyMount(748), "/y/file.txt", onlyCovered, "zfs"); ok || got != "/y/file.txt" {
				t.Fatalf("no reachable alias translated to %q, %v", got, ok)
			}
			// Component boundaries matter: this sibling is not covered.
			got, ok = h.translate(4242, legacyMount(746), "/x/sw454directory/file.txt", byDataset, "zfs")
			if !ok || got != "/srv/sw454directory/file.txt" {
				t.Fatalf("sibling translated to %q, %v", got, ok)
			}
		})
	}
}

func TestTranslateAllowsNestedMountOfTheSameFile(t *testing.T) {
	mounts, err := mounttable.Parse(strings.NewReader(
		"63 35 0:54 / /mnt/pool1 rw - zfs pool1 rw\n" +
			"80 35 0:54 / /srv rw - zfs pool1 rw\n" +
			"81 80 0:54 /sw454dir /srv/sw454dir rw - zfs pool1 rw\n"))
	if err != nil {
		t.Fatal(err)
	}
	table := mounttable.Visible(mounts, "zfs")
	h, _, _ := newCaptureHostPaths(t)
	byDataset := hostMountpoints(mounts, table, []string{"/srv", "/mnt/pool1"}, "zfs")
	got, ok := h.translate(4242, legacyMount(748), "/y/file.txt", byDataset, "zfs")
	if !ok || got != "/srv/sw454dir/file.txt" {
		t.Fatalf("same-file nested mount translated to %q, %v", got, ok)
	}
}

func TestTranslateDoesNotTrustLegacyMountAfterWriterExits(t *testing.T) {
	h, byDataset, _ := newCaptureHostPaths(t)
	h.translate(4242, legacyMount(746), "/x/first.txt", byDataset, "zfs")
	got, ok := h.translate(9999, legacyMount(746), "/x/second.txt", byDataset, "zfs")
	if ok || got != "/x/second.txt" {
		t.Fatalf("unverifiable legacy mount translated to %q, %v", got, ok)
	}
}
