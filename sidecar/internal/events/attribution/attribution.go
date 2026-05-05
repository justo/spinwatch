package attribution

import (
	"bufio"
	"fmt"
	"os"
	"regexp"
	"strings"
)

// ProcessAttribution describes the identity of a process that wrote to a watched path.
// All fields are best-effort: unresolvable fields are left as zero values.
type ProcessAttribution struct {
	Name          string // process name from /proc/{pid}/comm
	ContainerID   string // Docker container ID from cgroup, "" for bare processes
	ContainerName string // human-readable container name, "" if not a container or unresolvable

	// TODO: investigate feasibility on TrueNAS Scale / Alpine for future expansion:
	// UserID      int    // /proc/{pid}/status → Uid line
	// CommandLine string // /proc/{pid}/cmdline (null-separated args)
	// CgroupPath  string // raw cgroup path — useful for non-Docker runtimes (podman, containerd)
	// Namespace   string // /proc/{pid}/ns/pid — disambiguate PIDs across namespaces
}

// NameResolver resolves a container ID to its human-readable name.
// Implementations must be safe for concurrent use.
type NameResolver interface {
	Resolve(id string) string
}

type noopResolver struct{}

func (noopResolver) Resolve(string) string { return "" }

// Attributor resolves per-PID process identity, including optional container context.
type Attributor struct {
	resolver NameResolver
}

// NewAttributor creates an Attributor. Pass nil to disable container name resolution.
func NewAttributor(resolver NameResolver) *Attributor {
	if resolver == nil {
		resolver = noopResolver{}
	}
	return &Attributor{resolver: resolver}
}

// Attribute resolves the full process identity for pid.
// Returns a zero ProcessAttribution if pid is 0 or /proc is unreadable.
func (a *Attributor) Attribute(pid int) ProcessAttribution {
	if pid <= 0 {
		return ProcessAttribution{}
	}
	var attr ProcessAttribution
	if comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err == nil {
		attr.Name = strings.TrimSpace(string(comm))
	}
	attr.ContainerID = containerIDFromPID(pid)
	if attr.ContainerID != "" {
		attr.ContainerName = a.resolver.Resolve(attr.ContainerID)
	}
	return attr
}

var (
	cgroupV1RE = regexp.MustCompile(`\d+:[^:]*:/docker/([a-f0-9]{12,64})`)
	cgroupV2RE = regexp.MustCompile(`0::/system\.slice/docker-([a-f0-9]{12,64})\.scope`)
	// cgroupV2RelRE handles the private-cgroupns case: when the sidecar has its own
	// cgroup namespace (Docker default), the kernel renders sibling container cgroups
	// as relative paths — "0::/../<id>" — instead of the absolute "0::/docker/<id>".
	cgroupV2RelRE = regexp.MustCompile(`0::(?:/\.\.)+/([a-f0-9]{12,64})$`)
)

func containerIDFromPID(pid int) string {
	path := fmt.Sprintf("/proc/%d/cgroup", pid)
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		if id := parseCgroupLine(scanner.Text()); id != "" {
			return id
		}
	}
	return ""
}

func parseCgroupLine(line string) string {
	line = strings.TrimSpace(line)
	if m := cgroupV1RE.FindStringSubmatch(line); m != nil {
		return m[1]
	}
	if m := cgroupV2RE.FindStringSubmatch(line); m != nil {
		return m[1]
	}
	if m := cgroupV2RelRE.FindStringSubmatch(line); m != nil {
		return m[1]
	}
	return ""
}
