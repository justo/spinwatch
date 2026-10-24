package attribution

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func cgroupCapture(t *testing.T, name string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "..", "test", "hostsim", "testdata", "cgroup", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return primaryCgroupPath(strings.Split(strings.TrimSpace(string(body)), "\n"))
}

// TrueNAS uses the cgroupfs driver, so a container is /docker/<id> and the
// daemon that starts it is /system.slice/docker.service (#280).
func TestDetectRuntime_Captured(t *testing.T) {
	cases := map[string]string{
		"docker-container.txt":      "docker",
		"dockerd-service.txt":       "systemd",
		"containerd-service.txt":    "systemd",
		"middlewared-service.txt":   "systemd",
		"libvirt-lxc-container.txt": "lxc",
	}
	for fixture, want := range cases {
		path := cgroupCapture(t, fixture)
		if got := detectRuntime(path); got != want {
			t.Errorf("detectRuntime(%q) = %q, want %q", path, got, want)
		}
	}
}

// No TrueNAS release uses the systemd cgroup driver, so this shape is asserted
// rather than captured.
func TestDetectRuntime_ScopeIsStillAContainer(t *testing.T) {
	const scope = "/system.slice/docker-71a5a4757564fe3f83737dede9dc35048ae204bb6e12d2ab4085774323967acd.scope"
	if got := detectRuntime(scope); got != "docker" {
		t.Errorf("detectRuntime(%q) = %q, want docker", scope, got)
	}
}
