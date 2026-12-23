package attribution

import (
	"strings"
	"testing"
)

// --- parseCgroupLine ---

func TestParseCgroupLine_Empty(t *testing.T) {
	if got := parseCgroupLine(""); got != "" {
		t.Errorf("empty line: got %q, want empty", got)
	}
}

func TestParseCgroupLine_WhitespaceOnly(t *testing.T) {
	if got := parseCgroupLine("   \t  "); got != "" {
		t.Errorf("whitespace-only: got %q, want empty", got)
	}
}

func TestParseCgroupLine_NonDockerProcess(t *testing.T) {
	lines := []string{
		"12:memory:/system.slice/sshd.service",
		"0::/",
		"0::/init.scope",
		"11:blkio:/",
	}
	for _, line := range lines {
		if got := parseCgroupLine(line); got != "" {
			t.Errorf("non-docker line %q: got %q, want empty", line, got)
		}
	}
}

// cgroup v1 Docker format: "N:subsystem:/docker/<id>"

func TestParseCgroupLine_V1Docker_MinimumID(t *testing.T) {
	// 12-character hex ID is the minimum the regex accepts.
	line := "12:devices:/docker/abc123def456"
	got := parseCgroupLine(line)
	if got != "abc123def456" {
		t.Errorf("v1 12-char ID: got %q, want abc123def456", got)
	}
}

func TestParseCgroupLine_V1Docker_FullID(t *testing.T) {
	id := "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
	line := "12:devices:/docker/" + id
	got := parseCgroupLine(line)
	if got != id {
		t.Errorf("v1 64-char ID: got %q, want %q", got, id)
	}
}

func TestParseCgroupLine_V1Docker_TooShortID(t *testing.T) {
	// 11-char IDs are below the minimum (12) and must not match.
	line := "12:devices:/docker/abc123def45" // 11 chars
	got := parseCgroupLine(line)
	if got != "" {
		t.Errorf("v1 11-char ID should not match: got %q", got)
	}
}

func TestParseCgroupLine_V1Docker_VariousSubsystems(t *testing.T) {
	for _, subsystem := range []string{"memory", "cpu", "blkio", "freezer"} {
		line := "10:" + subsystem + ":/docker/abc123def456"
		got := parseCgroupLine(line)
		if got != "abc123def456" {
			t.Errorf("subsystem %q: got %q, want abc123def456", subsystem, got)
		}
	}
}

func TestParseCgroupLine_V1Docker_UppercaseHexNoMatch(t *testing.T) {
	// The regex only matches lowercase hex [a-f0-9]; uppercase is not a Docker ID.
	line := "12:devices:/docker/ABC123DEF456"
	got := parseCgroupLine(line)
	if got != "" {
		t.Errorf("uppercase hex should not match v1: got %q", got)
	}
}

// cgroup v2 Docker format: "0::/system.slice/docker-<id>.scope"

func TestParseCgroupLine_V2Docker(t *testing.T) {
	id := "abc123def45678901234567890123456789012345678901234567890123abcd"
	line := "0::/system.slice/docker-" + id + ".scope"
	got := parseCgroupLine(line)
	if got != id {
		t.Errorf("v2 docker: got %q, want %q", got, id)
	}
}

func TestParseCgroupLine_V2Docker_MinimumID(t *testing.T) {
	line := "0::/system.slice/docker-abc123def456.scope"
	got := parseCgroupLine(line)
	if got != "abc123def456" {
		t.Errorf("v2 12-char ID: got %q, want abc123def456", got)
	}
}

// cgroup v2 relative format (private cgroup namespace): "0::/../<id>"
// Appears when the probe has its own cgroup namespace and sees sibling containers
// as relative paths.

func TestParseCgroupLine_V2Relative_OneLevel(t *testing.T) {
	line := "0::/../abc123def456"
	got := parseCgroupLine(line)
	if got != "abc123def456" {
		t.Errorf("v2 relative 1-level: got %q, want abc123def456", got)
	}
}

func TestParseCgroupLine_V2Relative_MultipleLevels(t *testing.T) {
	line := "0::/../../abc123def456"
	got := parseCgroupLine(line)
	if got != "abc123def456" {
		t.Errorf("v2 relative 2-level: got %q, want abc123def456", got)
	}
}

func TestParseCgroupLine_V2Relative_RequiresTrailingEnd(t *testing.T) {
	// The regex has $ anchor, so path must end at the container ID.
	line := "0::/../abc123def456/extra"
	got := parseCgroupLine(line)
	if got != "" {
		t.Errorf("v2 relative with extra suffix should not match: got %q", got)
	}
}

func TestParseCgroupLine_V2Relative_TooShortID(t *testing.T) {
	line := "0::/../abc123" // 6 chars — below minimum 12
	got := parseCgroupLine(line)
	if got != "" {
		t.Errorf("v2 relative 6-char ID should not match: got %q", got)
	}
}

func TestParseCgroupLine_LeadingWhitespace(t *testing.T) {
	// parseCgroupLine trims space before matching.
	line := "  12:devices:/docker/abc123def456  "
	got := parseCgroupLine(line)
	if got != "abc123def456" {
		t.Errorf("leading/trailing space: got %q, want abc123def456", got)
	}
}

// The path is chosen by whoever owns the cgroup, so an id counts only as the container's own path component.
func TestParseCgroupLine_IgnoresLookalikes(t *testing.T) {
	const id = "abc123def456"
	for _, line := range []string{
		"0::/user.slice/1::/docker/" + id,
		"0::/user.slice/0::/system.slice/docker-" + id + ".scope",
		"0::/user.slice/0::/../" + id,
		"0::/docker/" + id + "-suffix",
		"0::/docker/" + strings.Repeat("a", 65),
		"0::/system.slice/docker-" + id + ".scope.d",
	} {
		if got := parseCgroupLine(line); got != "" {
			t.Errorf("%q read as container %q", line, got)
		}
	}
	for _, line := range []string{"0::/docker/" + id + "/init.scope", "0::/system.slice/docker-" + id + ".scope/init.scope"} {
		if got := parseCgroupLine(line); got != id {
			t.Errorf("nested cgroup %q read as %q", line, got)
		}
	}
}

// --- NewAttributor ---

func TestNewAttributor_NilResolver_DoesNotPanic(t *testing.T) {
	a := NewAttributor(nil)
	if a == nil {
		t.Error("NewAttributor(nil) returned nil")
	}
}

func TestNewAttributor_WithResolver(t *testing.T) {
	r := &mockResolver{}
	a := NewAttributor(r)
	if a == nil {
		t.Error("NewAttributor(resolver) returned nil")
	}
}

// --- helpers ---

type mockResolver struct {
	onResolve func(string) ContainerInfo
}

func (m *mockResolver) Resolve(id string) ContainerInfo {
	if m.onResolve != nil {
		return m.onResolve(id)
	}
	return ContainerInfo{}
}
