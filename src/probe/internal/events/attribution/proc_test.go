package attribution

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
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

func TestAttribute_RicherFieldsFromSyntheticProc(t *testing.T) {
	root := t.TempDir()
	// Parent (the service), then a generic child shelling out.
	writeProc(t, root, 1000, map[string]string{
		"comm": "sonarr\n",
	})
	writeProc(t, root, 1234, map[string]string{
		"comm":    "python\n",
		"cmdline": "python\x00/app/worker.py\x00--once\x00",
		"stat":    "1234 (python) S 1000 1234 1234 0 -1 ...",
		"status":  "Name:\tpython\nUid:\t3000\t3000\t3000\t3000\n",
		"cgroup":  "0::/system.slice/docker-abc123def456.scope\n",
	})

	a := newAttributor(nil, root)
	got := a.Attribute(1234)

	if got.Name != "python" {
		t.Errorf("Name = %q, want python", got.Name)
	}
	if got.CommandLine != "python /app/worker.py --once" {
		t.Errorf("CommandLine = %q", got.CommandLine)
	}
	if got.ParentPID != 1000 || got.ParentProcess != "sonarr" {
		t.Errorf("parent = %d/%q, want 1000/sonarr", got.ParentPID, got.ParentProcess)
	}
	if got.UserID == nil || *got.UserID != 3000 {
		t.Errorf("UserID = %v, want 3000", got.UserID)
	}
	if got.ContainerID != "abc123def456" {
		t.Errorf("ContainerID = %q, want abc123def456", got.ContainerID)
	}
	if got.Runtime != "docker" {
		t.Errorf("Runtime = %q, want docker", got.Runtime)
	}
}

func TestAttribute_MissingFilesDegradeToZero(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 42, map[string]string{"comm": "bash\n"}) // only comm present

	a := newAttributor(nil, root)
	got := a.Attribute(42)

	if got.Name != "bash" {
		t.Errorf("Name = %q, want bash", got.Name)
	}
	if got.CommandLine != "" || got.ParentPID != 0 || got.UserID != nil ||
		got.ContainerID != "" || got.Runtime != "" {
		t.Errorf("expected zero-valued enrichment for sparse proc, got %+v", got)
	}
}

func TestParsePPIDFromStat(t *testing.T) {
	tests := []struct {
		name string
		stat string
		want int
	}{
		{"simple", "1234 (python) S 1000 1234 ...", 1000},
		{"comm with spaces and parens", "55 (sh -c (x)) S 7 55 ...", 7},
		{"truncated", "9 (x)", 0},
		{"garbage", "not a stat line", 0},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := parsePPIDFromStat(tc.stat); got != tc.want {
				t.Errorf("parsePPIDFromStat(%q) = %d, want %d", tc.stat, got, tc.want)
			}
		})
	}
}

func TestDetectRuntime(t *testing.T) {
	tests := []struct {
		path string
		want string
	}{
		{"/system.slice/docker-abc.scope", "docker"},
		{"/machine.slice/libpod-xyz.scope", "podman"},
		{"/kubepods/burstable/pod123", "kubernetes"},
		{"/lxc/mycontainer", "lxc"},
		{"/system.slice/sshd.service", "systemd"},
		{"/", ""},
		{"", ""},
	}
	for _, tc := range tests {
		if got := detectRuntime(tc.path); got != tc.want {
			t.Errorf("detectRuntime(%q) = %q, want %q", tc.path, got, tc.want)
		}
	}
}

func TestPidCacheTTL(t *testing.T) {
	now := time.Unix(0, 0)
	c := newPidCache()
	c.now = func() time.Time { return now }

	c.put(1, ProcessAttribution{Name: "first"})
	if got, ok := c.get(1); !ok || got.Name != "first" {
		t.Fatalf("fresh entry: got %v ok=%v", got, ok)
	}

	now = now.Add(pidCacheTTL + time.Second)
	if _, ok := c.get(1); ok {
		t.Error("entry should have expired past TTL")
	}
}

// An executable whose path contains spaces is why Executable exists: joining
// argv for CommandLine makes argv[0]'s end unknowable, so the full name can only
// be recovered from argv[0] itself. The kernel clips comm to 15 chars.
func TestAttribute_ExecutablePreservesSpacesInArgv0(t *testing.T) {
	root := t.TempDir()
	const exe = "/usr/lib/nimbusvault/Nimbus Vault Daemon"
	writeProc(t, root, 4321, map[string]string{
		"comm":    "Nimbus Vault Da\n",
		"cmdline": exe + "\x00--config\x00/etc/nimbus.conf\x00",
	})

	got := newAttributor(nil, root).Attribute(4321)

	if got.Executable != exe {
		t.Errorf("Executable = %q, want %q", got.Executable, exe)
	}
	if want := exe + " --config /etc/nimbus.conf"; got.CommandLine != want {
		t.Errorf("CommandLine = %q, want %q", got.CommandLine, want)
	}
	if got.Name != "Nimbus Vault Da" {
		t.Errorf("Name = %q, want the truncated comm", got.Name)
	}
}

func TestAttribute_ExecutableEmptyForKernelThreads(t *testing.T) {
	root := t.TempDir()
	// Kernel threads have an empty cmdline.
	writeProc(t, root, 7, map[string]string{"comm": "kswapd0\n", "cmdline": ""})

	got := newAttributor(nil, root).Attribute(7)

	if got.Executable != "" {
		t.Errorf("Executable = %q, want empty", got.Executable)
	}
	if got.CommandLine != "" {
		t.Errorf("CommandLine = %q, want empty", got.CommandLine)
	}
}

// A container's first events come from runc before it execs the program, under
// the same pid; the cached name must not outlive the exec.
func TestAttribute_ReReadsAfterExec(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 4242, map[string]string{
		"comm":    "runc:[2:INIT]\n",
		"cmdline": "runc\x00init\x00",
		"cgroup":  "0::/docker/abc123def456abc123def456\n",
	})
	a := newAttributor(nil, root)
	if got := a.Attribute(4242).Name; got != "runc:[2:INIT]" {
		t.Fatalf("before exec: Name = %q", got)
	}
	writeProc(t, root, 4242, map[string]string{"comm": "sh\n", "cmdline": "sh\x00-c\x00echo\x00"})
	got := a.Attribute(4242)
	if got.Name != "sh" || got.CommandLine != "sh -c echo" {
		t.Errorf("after exec: Name %q, CommandLine %q; want sh, sh -c echo", got.Name, got.CommandLine)
	}
}

func TestAttribute_KeepsTheEntryOfAnExitedProcess(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 4242, map[string]string{"comm": "rsync\n", "cmdline": "rsync\x00-a\x00"})
	a := newAttributor(nil, root)
	a.Attribute(4242)
	if err := os.RemoveAll(filepath.Join(root, "4242")); err != nil {
		t.Fatal(err)
	}
	if got := a.Attribute(4242); got.Name != "rsync" || got.CommandLine != "rsync -a" {
		t.Errorf("exited process = %q/%q, want the cached rsync -a", got.Name, got.CommandLine)
	}
}

func TestAttribute_NamesAContainerTheRegistryLearnsLater(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 4242, map[string]string{
		"comm":   "jellyfin\n",
		"cgroup": "0::/docker/abc123def456abc123def456\n",
	})
	known := false
	reads := 0
	a := newAttributor(&mockResolver{onResolve: func(string) ContainerInfo {
		reads++
		if known {
			return ContainerInfo{Name: "jellyfin", Project: "ix-jellyfin"}
		}
		return ContainerInfo{}
	}}, root)
	if got := a.Attribute(4242).ContainerName; got != "" {
		t.Fatalf("before the registry knows it: ContainerName = %q", got)
	}
	known = true
	if got := a.Attribute(4242); got.ContainerName != "jellyfin" || got.ComposeProject != "ix-jellyfin" {
		t.Errorf("after: %q/%q, want jellyfin/ix-jellyfin", got.ContainerName, got.ComposeProject)
	}
	a.Attribute(4242)
	if reads != 2 {
		t.Errorf("resolver asked %d times, want 2: a named entry is not re-resolved", reads)
	}
}

func TestAttribute_AnUnnamedContainerHitDoesNotExtendTheTTL(t *testing.T) {
	root := t.TempDir()
	writeProc(t, root, 4242, map[string]string{
		"comm":    "worker\n",
		"cmdline": "worker\x00",
		"cgroup":  "0::/docker/abc123def456abc123def456\n",
	})
	a := newAttributor(&mockResolver{onResolve: func(string) ContainerInfo { return ContainerInfo{} }}, root)
	now := time.Unix(0, 0)
	a.cache.now = func() time.Time { return now }
	a.Attribute(4242)
	now = now.Add(pidCacheTTL / 2)
	a.Attribute(4242)
	writeProc(t, root, 4242, map[string]string{"comm": "worker\n", "cmdline": "worker\x00--reused\x00"})
	now = now.Add(pidCacheTTL/2 + time.Second)
	if got := a.Attribute(4242).CommandLine; got != "worker --reused" {
		t.Errorf("CommandLine = %q, want the entry to expire on its original TTL", got)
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
