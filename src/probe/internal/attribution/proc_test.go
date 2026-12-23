package attribution

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

// writeProc lays down a synthetic /proc/<pid>/<file> tree under root.
func writeProc(t *testing.T, root string, pid int, files map[string]string) {
	t.Helper()
	dir := filepath.Join(root, strconv.Itoa(pid))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func TestReadInstanceChecksLifetimeCommAndCgroup(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 77, map[string]string{
		"comm":    "restic\n",
		"stat":    "77 (restic) S 1 77 77 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4242 100",
		"cgroup":  "0::/system.slice/docker-abc123def456.scope\n",
		"cmdline": "/fake/bin/restic\x00--password-file\x00example-secret\x00snapshots\x00",
	})
	a := newAttributor(instanceResolver{}, root)
	cgroups := t.TempDir()
	dir := filepath.Join(cgroups, "system.slice/docker-abc123def456.scope")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	id := info.Sys().(*syscall.Stat_t).Ino
	got := a.readInstance(77, 4242, "restic", id, true, true, cgroups)
	if got.CommandLine != "/fake/bin/restic --password-file [redacted] snapshots" || !got.CgroupVerified ||
		got.CgroupPath != "/system.slice/docker-abc123def456.scope" || a.Container(got.ContainerID).Name != "test-app" {
		t.Fatal("matching process lost its masked argv or verified container")
	}
	for _, query := range []struct {
		ticks uint64
		comm  string
		id    uint64
	}{
		{4241, "restic", id},
		{4242, "prior-comm", id},
		{4242, "restic", id + 1},
	} {
		if got := a.readInstance(77, query.ticks, query.comm, query.id, true, true, cgroups); got != (InstanceMetadata{}) {
			t.Error("identity from a different lifetime, comm or cgroup")
		}
	}
	if got := a.readInstance(77, 4242, "restic", 0, true, true, cgroups); got.CommandLine == "" || got.CgroupVerified || got.ContainerID != "" || got.CgroupPath != "" {
		t.Fatal("missing cgroup ID blocked argv or furnished a container")
	}
}

func TestReadInstanceMetadataCapturesVerifiedParentAndRootUID(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 77, map[string]string{
		"stat":    "77 (restic) S 76 77 77 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4242 100",
		"status":  "Name:\trestic\nUid:\t0\t1001\t1001\t1001\n",
		"cmdline": "/fake/bin/restic\x00snapshots\x00",
	})
	writeProc(t, root, 76, map[string]string{
		"stat": "76 (backup-parent) S 1 76 76 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4000 100",
	})
	a := newAttributor(nil, root)
	got := a.readInstance(77, 4242, "restic", 0, true, false, t.TempDir())
	if got.ParentCommand != "backup-parent" || got.UserID == nil || *got.UserID != 0 || got.CommandLine != "/fake/bin/restic snapshots" {
		t.Fatalf("metadata = %+v", got)
	}
}

func TestReadInstanceMetadataUnknownParentDoesNotInventAncestry(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 77, map[string]string{
		"stat":   "77 (restic) S 76 77 77 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4242 100",
		"status": "Name:\trestic\nUid:\t1000\t1000\t1000\t1000\n",
	})
	writeProc(t, root, 76, map[string]string{"stat": "76 (reused) S 1 76 76 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 5000 100"})
	got := newAttributor(nil, root).readInstance(77, 4242, "restic", 0, false, false, t.TempDir())
	if got.ParentCommand != "" || got.UserID == nil || *got.UserID != 1000 {
		t.Fatalf("metadata = %+v", got)
	}
}

func TestReadInstanceDropsPartialArgv(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 78, map[string]string{
		"stat":    "78 (smbd (worker)) S 1 78 78 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4242 100",
		"cmdline": "smbd\x00--foreground\x00http://fictional-user:" + strings.Repeat("x", 16<<10) + "@example.invalid\x00",
	})
	a := newAttributor(nil, root)
	if got := a.ReadInstance(78, 4242, "smbd (worker)", 0, true, false); got.CommandLine != "smbd --foreground" {
		t.Fatal("partial argument escaped or a preceding complete argument was lost")
	}
	writeProc(t, root, 78, map[string]string{"cmdline": "smbd --password=fictional-example\x00"})
	if got := a.ReadInstance(78, 4242, "smbd (worker)", 0, true, false); got.CommandLine != "smbd --password=[redacted]" {
		t.Fatal("a rewritten process title escaped command masking")
	}
}

type instanceResolver struct{}

func (instanceResolver) Resolve(id string) ContainerInfo {
	if id == "abc123def456" {
		return ContainerInfo{Name: "test-app"}
	}
	return ContainerInfo{}
}

func TestContainerCgroupsFindsContainerWithoutLiveTask(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "system.slice/docker-abc123def456.scope")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "docker/abc123def456-suffix"), 0o755); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	got := containerCgroups(root)
	want := ContainerCgroup{ID: "abc123def456", Path: "/system.slice/docker-abc123def456.scope"}
	if len(got) != 1 || got[info.Sys().(*syscall.Stat_t).Ino] != want {
		t.Fatalf("wrong directory matched: %+v", got)
	}
}

func TestReadInstanceMasksARewrittenTitleBeforeLeftoverArguments(t *testing.T) {
	for cmdline, want := range map[string]string{
		"worker --password\x00fictional multi word\x00--verbose\x00": "worker --password [redacted] --verbose",
		"worker --password=fictional-example\x00--verbose\x00":       "worker --password=[redacted] --verbose",
		"worker --password\x00fictional-example\x00":                 "worker --password [redacted]",
	} {
		root := t.TempDir()
		writeProc(t, root, 78, map[string]string{
			"stat":    "78 (worker) S 1 78 78 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4242 100",
			"cmdline": cmdline,
		})
		if got := newAttributor(nil, root).ReadInstance(78, 4242, "worker", 0, true, false); got.CommandLine != want {
			t.Errorf("command line = %q, want %q", got.CommandLine, want)
		}
	}
}

func TestReadInstanceFailsClosed(t *testing.T) {
	const stat = "77 (worker) S 1 77 77 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4242 100"
	for name, stat := range map[string]string{
		"no comm":           "77 worker S 1",
		"short stat":        "77 (worker) S 1 77",
		"no fields":         "77 (worker)",
		"bad start time":    strings.Replace(stat, "4242", "soon", 1),
		"bad parent":        strings.Replace(stat, "S 1", "S x", 1),
		"negative parent":   strings.Replace(stat, "S 1", "S -1", 1),
		"another start":     strings.Replace(stat, "4242", "4243", 1),
		"comm with a paren": strings.Replace(stat, "(worker)", "(worker) (x)", 1),
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			writeProc(t, root, 77, map[string]string{"stat": stat, "cmdline": "worker\x00--run\x00", "status": "Uid:\t0\t0\t0\t0\n"})
			if got := newAttributor(nil, root).ReadInstance(77, 4242, "worker", 0, true, false); got != (InstanceMetadata{}) {
				t.Errorf("served %+v", got)
			}
		})
	}
	a := newAttributor(nil, t.TempDir())
	for _, pid := range []int{-1, 0, 77} {
		if got := a.ReadInstance(pid, 4242, "worker", 0, true, true); got != (InstanceMetadata{}) {
			t.Errorf("pid %d served %+v", pid, got)
		}
	}
}

func TestReadInstanceOmitsAnUnreadableUID(t *testing.T) {
	for _, status := range []string{"", "Uid:\t1000\n", "Uid:\tx\t0\t0\t0\n", "Uid:\t4294967296\t0\t0\t0\n", "Name:\tworker\n"} {
		root := t.TempDir()
		writeProc(t, root, 77, map[string]string{
			"stat":    "77 (worker) S 1 77 77 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4242 100",
			"cmdline": "worker\x00",
			"status":  status,
		})
		got := newAttributor(nil, root).ReadInstance(77, 4242, "worker", 0, true, false)
		if got.UserID != nil || got.CommandLine != "worker" {
			t.Errorf("status %q: metadata = %+v", status, got)
		}
	}
}
