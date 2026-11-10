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

	// Container context (#172). Resolved from the same Docker inspect call as
	// ContainerName, so they cost nothing extra. Compose fields are empty for
	// containers started outside compose; on TrueNAS every app is a compose
	// project, so ComposeProject is the app instance and ComposeService the
	// role within it.
	ContainerImage string // image reference the container was created from
	ComposeProject string // com.docker.compose.project (TrueNAS: ix-<app_name>)
	ComposeService string // com.docker.compose.service

	// Richer enrichment signals (#53) — captured here because the process often
	// exits before the web service polls, so they cannot be read retroactively.
	CommandLine   string // /proc/<pid>/cmdline (argv, space-joined)
	Executable    string // argv[0] verbatim — spaces in the path survive, unlike CommandLine
	ParentPID     int    // ppid from /proc/<pid>/stat
	ParentProcess string // /proc/<ppid>/comm
	UserID        *int   // real uid from /proc/<pid>/status; nil if unreadable
	CgroupPath    string // raw cgroup path — disambiguates non-Docker runtimes
	Runtime       string // docker | podman | containerd | kubernetes | lxc | systemd | ""
}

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

// Attributor resolves per-PID process identity, including container context and
// the richer enrichment signals. Safe for concurrent use.
type Attributor struct {
	resolver ContainerResolver
	proc     procReader
	cache    *pidCache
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
	return &Attributor{
		resolver: resolver,
		proc:     newProcReader(procRoot),
		cache:    newPidCache(),
	}
}

// Attribute is memoised per-PID for a short window. An invalid pid yields a
// zero ProcessAttribution.
func (a *Attributor) Attribute(pid int) ProcessAttribution {
	if pid <= 0 {
		return ProcessAttribution{}
	}
	if cached, ok := a.cache.get(pid); ok && !a.renamed(pid, cached) {
		if cached.ContainerID != "" && cached.ContainerName == "" {
			a.resolveContainer(&cached)
			a.cache.update(pid, cached)
		}
		return cached
	}
	attr := a.read(pid)
	a.cache.put(pid, attr)
	return attr
}

// renamed reports a comm that moved since the entry was cached: an exec (a
// container's runc:[2:INIT] becoming its program, an entrypoint's `exec`) or a
// self-rename. An exited process reads "" and keeps the entry it left.
func (a *Attributor) renamed(pid int, cached ProcessAttribution) bool {
	comm := a.proc.comm(pid)
	return comm != "" && comm != cached.Name
}

func (a *Attributor) read(pid int) ProcessAttribution {
	attr := ProcessAttribution{
		Name:        a.proc.comm(pid),
		CommandLine: a.proc.commandLine(pid),
		Executable:  a.proc.executable(pid),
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
		a.resolveContainer(&attr)
	}
	return attr
}

// resolveContainer is a snapshot lookup, cheap enough to retry on every cache
// hit until the app registry names a container it first missed.
func (a *Attributor) resolveContainer(attr *ProcessAttribution) {
	info := a.resolver.Resolve(attr.ContainerID)
	attr.ContainerName = info.Name
	attr.ContainerImage = info.Image
	attr.ComposeProject = info.Project
	attr.ComposeService = info.Service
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
	for _, pattern := range []*regexp.Regexp{cgroupV1RE, cgroupV2RE, cgroupV2RelRE} {
		if match := pattern.FindStringSubmatch(line); match != nil {
			return match[1]
		}
	}
	return ""
}
