package attribution

import (
	"regexp"
	"strings"
)

// ProcessAttribution describes the identity of a process that touched a watched
// path, captured at fanotify event time. All fields are best-effort: anything
// unresolvable is left as its zero value (nil for UserID, so a real uid 0 stays
// distinct from "unreadable").
type ProcessAttribution struct {
	Name          string // process name from /proc/<pid>/comm
	ContainerID   string // container ID from cgroup, "" for bare processes
	ContainerName string // human-readable container name, "" if not a container or unresolvable

	// Richer enrichment signals (#53) — captured here because the process often
	// exits before the web service polls, so they cannot be read retroactively.
	CommandLine   string // /proc/<pid>/cmdline (argv, space-joined)
	ParentPID     int    // ppid from /proc/<pid>/stat
	ParentProcess string // /proc/<ppid>/comm
	UserID        *int   // real uid from /proc/<pid>/status; nil if unreadable
	CgroupPath    string // raw cgroup path — disambiguates non-Docker runtimes
	Runtime       string // docker | podman | containerd | kubernetes | lxc | systemd | ""
}

// NameResolver resolves a container ID to its human-readable name.
// Implementations must be safe for concurrent use.
type NameResolver interface {
	Resolve(id string) string
}

type noopResolver struct{}

func (noopResolver) Resolve(string) string { return "" }

// Attributor resolves per-PID process identity, including container context and
// the richer enrichment signals. Safe for concurrent use.
type Attributor struct {
	resolver NameResolver
	proc     procReader
	cache    *pidCache
}

// NewAttributor creates an Attributor reading the real /proc. Pass nil to
// disable container name resolution.
func NewAttributor(resolver NameResolver) *Attributor {
	return newAttributor(resolver, "")
}

// newAttributor is the test-friendly constructor: procRoot overrides /proc.
func newAttributor(resolver NameResolver, procRoot string) *Attributor {
	if resolver == nil {
		resolver = noopResolver{}
	}
	return &Attributor{
		resolver: resolver,
		proc:     newProcReader(procRoot),
		cache:    newPidCache(),
	}
}

// Attribute resolves the full process identity for pid, memoised per-PID for a
// short window. Returns a zero ProcessAttribution if pid is invalid.
func (a *Attributor) Attribute(pid int) ProcessAttribution {
	if pid <= 0 {
		return ProcessAttribution{}
	}
	if cached, ok := a.cache.get(pid); ok {
		return cached
	}
	attr := a.read(pid)
	a.cache.put(pid, attr)
	return attr
}

// read gathers every signal for pid from /proc in one pass.
func (a *Attributor) read(pid int) ProcessAttribution {
	attr := ProcessAttribution{
		Name:        a.proc.comm(pid),
		CommandLine: a.proc.commandLine(pid),
		UserID:      a.proc.userID(pid),
	}
	if ppid := a.proc.parentPID(pid); ppid > 0 {
		attr.ParentPID = ppid
		attr.ParentProcess = a.proc.comm(ppid)
	}

	lines := a.proc.cgroupLines(pid)
	attr.CgroupPath = primaryCgroupPath(lines)
	attr.Runtime = detectRuntime(attr.CgroupPath)
	attr.ContainerID = containerIDFromLines(lines)
	if attr.ContainerID != "" {
		attr.ContainerName = a.resolver.Resolve(attr.ContainerID)
	}
	return attr
}

var (
	cgroupV1RE = regexp.MustCompile(`\d+:[^:]*:/docker/([a-f0-9]{12,64})`)
	cgroupV2RE = regexp.MustCompile(`0::/system\.slice/docker-([a-f0-9]{12,64})\.scope`)
	// cgroupV2RelRE handles the private-cgroupns case: when the probe has its own
	// cgroup namespace (Docker default), the kernel renders sibling container cgroups
	// as relative paths — "0::/../<id>" — instead of the absolute "0::/docker/<id>".
	cgroupV2RelRE = regexp.MustCompile(`0::(?:/\.\.)+/([a-f0-9]{12,64})$`)
)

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
