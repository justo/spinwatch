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

// TrueNAS runs Docker with the cgroupfs driver, so a container is /docker/<id>
// while the daemon that starts it is /system.slice/docker.service. Telling
// those apart is the whole job: the daemon writes every container's logs to the
// data-root, so mislabelling it hands the user a container to go and stop that
// does not exist (#280).
func TestDetectRuntime_Captured(t *testing.T) {
	cases := map[string]string{
		"docker-container.txt":    "docker",
		"dockerd-service.txt":     "systemd",
		"containerd-service.txt":  "systemd",
		"middlewared-service.txt": "systemd",
	}
	for fixture, want := range cases {
		path := cgroupCapture(t, fixture)
		if got := detectRuntime(path); got != want {
			t.Errorf("detectRuntime(%q) = %q, want %q", path, got, want)
		}
	}
}

// A container under the systemd cgroup driver is a .scope inside system.slice,
// so the service-unit check above must not swallow it. No TrueNAS release
// configures Docker that way, which is exactly why it is asserted rather than
// assumed.
func TestDetectRuntime_ScopeIsStillAContainer(t *testing.T) {
	const scope = "/system.slice/docker-71a5a4757564fe3f83737dede9dc35048ae204bb6e12d2ab4085774323967acd.scope"
	if got := detectRuntime(scope); got != "docker" {
		t.Errorf("detectRuntime(%q) = %q, want docker", scope, got)
	}
}
