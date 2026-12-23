package attribution

import (
	"regexp"
	"strings"
)

// ContainerInfo is what TrueNAS' app registry knows about a container beyond
// its id. Project is the app instance the user named in the UI and Service its
// role within it (`server`, `postgres`, `machine-learning`).
type ContainerInfo struct {
	Name    string
	Image   string
	Project string
	Service string
}

// ContainerResolver resolves a container ID to what the runtime knows about it.
// Implementations must be safe for concurrent use.
type ContainerResolver interface {
	Resolve(id string) ContainerInfo
}

type noopResolver struct{}

func (noopResolver) Resolve(string) ContainerInfo { return ContainerInfo{} }

// Attributor reads verified per-process identity from /proc for eBPF capture.
// Safe for concurrent use.
type Attributor struct {
	resolver ContainerResolver
	proc     procReader
}

// NewAttributor reads the real /proc. A nil resolver disables container
// resolution.
func NewAttributor(resolver ContainerResolver) *Attributor {
	return newAttributor(resolver, "")
}

func newAttributor(resolver ContainerResolver, procRoot string) *Attributor {
	if resolver == nil {
		resolver = noopResolver{}
	}
	return &Attributor{resolver: resolver, proc: newProcReader(procRoot)}
}

var (
	cgroupV1RE = regexp.MustCompile(`^\d+:[^:]*:/docker/([a-f0-9]{12,64})(?:/|$)`)
	cgroupV2RE = regexp.MustCompile(`^0::/system\.slice/docker-([a-f0-9]{12,64})\.scope(?:/|$)`)
	// cgroupV2RelRE handles the private-cgroupns case: when the probe has its own
	// cgroup namespace (Docker default), the kernel renders sibling container cgroups
	// as relative paths — "0::/../<id>" — instead of the absolute "0::/docker/<id>".
	cgroupV2RelRE = regexp.MustCompile(`^0::(?:/\.\.)+/([a-f0-9]{12,64})$`)
)

func parseCgroupLine(line string) string {
	line = strings.TrimSpace(line)
	for _, pattern := range []*regexp.Regexp{cgroupV1RE, cgroupV2RE, cgroupV2RelRE} {
		if match := pattern.FindStringSubmatch(line); match != nil {
			return match[1]
		}
	}
	return ""
}
