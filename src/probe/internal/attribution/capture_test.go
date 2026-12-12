package attribution

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TrueNAS uses the cgroupfs driver, so a container is /docker/<id> and the
// daemons beside it are services that must not read as containers (#280).
func TestParseCgroupLine_Captured(t *testing.T) {
	cases := map[string]string{
		"docker-container.txt":      "71a5a4757564fe3f83737dede9dc35048ae204bb6e12d2ab4085774323967acd",
		"dockerd-service.txt":       "",
		"containerd-service.txt":    "",
		"middlewared-service.txt":   "",
		"libvirt-lxc-container.txt": "",
	}
	for fixture, want := range cases {
		body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "cgroup", fixture))
		if err != nil {
			t.Fatalf("read fixture: %v", err)
		}
		line := strings.TrimSpace(string(body))
		if got := parseCgroupLine(line); got != want {
			t.Errorf("parseCgroupLine(%q) = %q, want %q", line, got, want)
		}
	}
}
