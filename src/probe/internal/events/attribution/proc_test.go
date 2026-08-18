package attribution

import (
	"os"
	"path/filepath"
	"strconv"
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
