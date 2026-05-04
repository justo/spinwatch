package docker_test

import (
	"testing"

	"github.com/justo/spinwatch/fatrace-sidecar/internal/docker"
)

func TestParseCgroupV1(t *testing.T) {
	line := `12:devices:/docker/a3f9b1c2d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1`
	id := docker.ParseCgroupLine(line)
	if id != "a3f9b1c2d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1" {
		t.Errorf("unexpected id: %q", id)
	}
}

func TestParseCgroupV2(t *testing.T) {
	line := `0::/system.slice/docker-a3f9b1c2d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1.scope`
	id := docker.ParseCgroupLine(line)
	if id != "a3f9b1c2d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1" {
		t.Errorf("unexpected id: %q", id)
	}
}

// TestParseCgroupV2Relative covers the private-cgroupns case observed on TrueNAS Scale:
// the sidecar has its own cgroup namespace, so sibling container cgroups appear as
// relative paths ("0::/../<id>") rather than absolute paths ("0::/docker/<id>").
func TestParseCgroupV2Relative(t *testing.T) {
	cases := []string{
		// one level up (sibling of sidecar)
		`0::/../f3851276106f15ab65f061d65194dd0fdaf3f241c304075f74756d7f2b591503`,
		// two levels up (nested hierarchy)
		`0::/../../f3851276106f15ab65f061d65194dd0fdaf3f241c304075f74756d7f2b591503`,
	}
	want := "f3851276106f15ab65f061d65194dd0fdaf3f241c304075f74756d7f2b591503"
	for _, line := range cases {
		id := docker.ParseCgroupLine(line)
		if id != want {
			t.Errorf("ParseCgroupLine(%q) = %q, want %q", line, id, want)
		}
	}
}

func TestParseCgroupV2AbsoluteDocker(t *testing.T) {
	// cgroupv2 + cgroupfs driver: absolute path without systemd scope wrapper
	line := `0::/docker/f3851276106f15ab65f061d65194dd0fdaf3f241c304075f74756d7f2b591503`
	id := docker.ParseCgroupLine(line)
	if id != "f3851276106f15ab65f061d65194dd0fdaf3f241c304075f74756d7f2b591503" {
		t.Errorf("unexpected id: %q", id)
	}
}

func TestParseCgroupNonContainer(t *testing.T) {
	line := `10:cpuset:/system.slice/sshd.service`
	id := docker.ParseCgroupLine(line)
	if id != "" {
		t.Errorf("expected empty for non-container, got %q", id)
	}
}

func TestParseCgroupEmpty(t *testing.T) {
	id := docker.ParseCgroupLine("")
	if id != "" {
		t.Errorf("expected empty for blank line, got %q", id)
	}
}
