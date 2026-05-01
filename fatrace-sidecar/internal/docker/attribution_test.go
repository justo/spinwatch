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
