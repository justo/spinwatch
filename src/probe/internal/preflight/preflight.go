// Package preflight verifies, once at probe startup, that the *host* provides
// the tools the probe depends on — reachable, and at versions it can work with
// — and produces a report the UI can render.
//
// Why this exists: since #147 the probe deliberately runs the host's zfs,
// zpool, blkid, hdparm and journalctl rather than bundling its own, so the
// host's install became part of the probe's contract. #149 made the two
// deployment faults (namespace unreachable, host binary missing) legible as
// errors, but one failure mode stays invisible without an explicit check: an
// old-but-working host. `zfs mount -j` needs OpenZFS >= 2.3.0 (JSON output
// landed there); below that, discovery does not fail, it comes back empty —
// indistinguishable from a host with no pools imported.
//
// Scope is deliberately limited to what the host supplies and we cannot control.
// The container's capabilities and bind mounts are ours — infra/docker-compose.yml
// grants privileged, both caps, and /dev + /mnt — so they are not checked here.
// Validating our own deploy manifest at runtime tells us nothing we did not
// already decide, and an operator who edits it has opted out. That is not a
// blind spot: a missing CAP_SYS_ADMIN stops nsenter entering PID 1, which
// surfaces as ErrHostNamespace on every host tool below, diagnosed through the
// thing that actually breaks. The bundled smartctl is ours too, and pinned in
// the Dockerfile, so it is not checked either.
//
// The report grades each check ok/warn/fail. Any fail means the probe cannot do
// its job and boots into diagnostic mode (see cmd/main.go) rather than serving
// misleading empty data; warns degrade a feature but keep monitoring working.
//
// Everything here is injected through Deps, so the whole package unit-tests
// with no host binaries, no privileges, and no ZFS.
package preflight

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"syscall"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// MinZFS is the floor for `zfs mount -j`: JSON output for the mount table
// landed in OpenZFS 2.3.0, and dataset discovery is built on it.
const MinZFS = "2.3.0"

// Status grades a single check.
const (
	StatusOK   = "ok"
	StatusWarn = "warn"
	StatusFail = "fail"
)

// Check is one verified dependency. The shape is the API contract — it is
// serialised onto GET /diagnostics and rendered directly by the frontend, so
// Detail must read as an operator-facing sentence with a remediation, not as a
// Go error string.
type Check struct {
	Name     string `json:"name"`
	Required string `json:"required"`
	Found    string `json:"found"`
	Status   string `json:"status"`
	Detail   string `json:"detail"`
}

// Report is the full preflight result.
//
// OK is false if any check failed. It is deliberately not a liveness signal:
// the probe stays up and serving when OK is false — that is the entire point of
// diagnostic mode — so /health's top-level "ok" must not be derived from this.
type Report struct {
	OK     bool    `json:"ok"`
	Checks []Check `json:"checks"`
}

// Failures returns the names of every failed check, for logging.
func (r Report) Failures() []string {
	var names []string
	for _, c := range r.Checks {
		if c.Status == StatusFail {
			names = append(names, c.Name)
		}
	}
	return names
}

// HasWarnings reports whether any check is degraded but non-fatal.
//
// Surfaced alongside OK on /health so the web service knows a warn-only report
// is worth fetching in full. Without it, a report that is OK but degraded looks
// identical to a clean one on the unauthenticated endpoint, and the operator
// never learns that (say) journalctl is missing and wake attribution is blind.
func (r Report) HasWarnings() bool {
	for _, c := range r.Checks {
		if c.Status == StatusWarn {
			return true
		}
	}
	return false
}

// Deps are the probe's dependencies on the outside world. Every one is a
// function so tests can supply canned banners and errors; the zero value of a
// getter is treated as "unavailable" rather than panicking.
type Deps struct {
	ZfsVersion        func() ([]byte, error)
	ZpoolVersion      func() ([]byte, error)
	BlkidVersion      func() ([]byte, error)
	HdparmVersion     func() ([]byte, error)
	JournalctlVersion func() ([]byte, error)

	// FanotifySupported attempts a real fanotify_init and returns the raw
	// errno. This is the host's *kernel*, not our container profile — an old
	// kernel or a seccomp policy can refuse fanotify regardless of what we
	// grant ourselves, and only an attempt distinguishes the cases.
	FanotifySupported func() error

	// PathExists reports whether a path is present, used to check that the
	// devices named in DEVICES actually exist on this host.
	PathExists func(path string) bool

	// Devices is the DEVICES allowlist as configured, empty when unset.
	Devices []string
}

// HostDeps builds the production Deps: real host commands and a real fanotify
// probe.
func HostDeps(devices []string, fanotifySupported func() error, pathExists func(string) bool) Deps {
	return Deps{
		ZfsVersion:        hostcmd.ZfsVersion,
		ZpoolVersion:      hostcmd.ZpoolVersion,
		BlkidVersion:      hostcmd.BlkidVersion,
		HdparmVersion:     hostcmd.HdparmVersion,
		JournalctlVersion: hostcmd.JournalctlVersion,
		FanotifySupported: fanotifySupported,
		PathExists:        pathExists,
		Devices:           devices,
	}
}

// Run executes every check and returns the report. It never returns an error:
// a check that cannot run *is* a result, and reporting it is this package's
// whole job.
//
// Grading follows the rule that a check fails only if the probe's core job —
// knowing which drives exist, what pool they're in, and when they wake — is
// impossible without it. Everything else warns:
//
//	zfs / zpool   fail  discovery and pool health are built on them
//	blkid         fail  pool membership comes from nowhere else
//	fanotify      fail  no fanotify means no wake events at all
//	journalctl    warn  loses daemon-wake attribution only
//	hdparm        warn  loses manual force-sleep only
//	devices       warn  affects only the drives named in DEVICES
func Run(d Deps) Report {
	checks := []Check{
		versionCheck(versionSpec{
			name: "zfs", floor: MinZFS, critical: true,
			get:   d.ZfsVersion,
			parse: parseZFSVersion,
			needs: "dataset discovery uses `zfs mount -j`, whose JSON output landed in OpenZFS 2.3.0",
		}),
		versionCheck(versionSpec{
			name: "zpool", floor: MinZFS, critical: true,
			get:   d.ZpoolVersion,
			parse: parseZFSVersion,
			needs: "pool health and scrub/resilver/trim state come from `zpool status`",
		}),
		presenceCheck(presenceSpec{
			name: "blkid", critical: true,
			get:   d.BlkidVersion,
			parse: parseBlkidVersion,
			needs: "pool membership is discovered by raw-probing block devices with blkid",
		}),
		presenceCheck(presenceSpec{
			name: "journalctl", critical: false,
			get:   d.JournalctlVersion,
			parse: parseJournalctlVersion,
			needs: "host-daemon wake attribution (smartd, middlewared, zed, …) reads the journal",
		}),
		presenceCheck(presenceSpec{
			name: "hdparm", critical: false,
			get:   d.HdparmVersion,
			parse: parseHdparmVersion,
			needs: "manually forcing a drive to standby uses `hdparm -y`",
		}),
		fanotifyCheck(d),
	}
	if c, ok := devicesCheck(d); ok {
		checks = append(checks, c)
	}

	report := Report{OK: true, Checks: checks}
	for _, c := range checks {
		if c.Status == StatusFail {
			report.OK = false
		}
	}
	return report
}

type versionSpec struct {
	name     string
	floor    string
	critical bool
	get      func() ([]byte, error)
	parse    func([]byte) string
	needs    string
}

// versionCheck grades a tool that must be present *and* recent enough.
func versionCheck(s versionSpec) Check {
	c := Check{Name: s.name, Required: ">=" + s.floor}
	out, err := invoke(s.get)
	if err != nil {
		c.Status = failOrWarn(s.critical)
		c.Detail = unreachableDetail(s.name, s.needs, err)
		return c
	}

	c.Found = s.parse(out)
	if c.Found == "" {
		// Present and running, but the banner didn't parse. Refusing to boot
		// over a reworded version string would be a worse failure than running
		// against an untested version, so this is always a warn.
		c.Status = StatusWarn
		c.Detail = fmt.Sprintf("%s is present but its version could not be read from %q — "+
			"assuming it is usable; %s", s.name, firstLine(out), s.needs)
		return c
	}
	if !atLeast(c.Found, s.floor) {
		c.Status = failOrWarn(s.critical)
		c.Detail = fmt.Sprintf("the host has %s %s but the probe needs >= %s — %s. Upgrade the host's %s",
			s.name, c.Found, s.floor, s.needs, s.name)
		return c
	}
	c.Status = StatusOK
	return c
}

type presenceSpec struct {
	name     string
	critical bool
	get      func() ([]byte, error)
	parse    func([]byte) string
	needs    string
}

// presenceCheck grades a tool that only has to exist — no version floor is
// known to matter for it.
func presenceCheck(s presenceSpec) Check {
	c := Check{Name: s.name, Required: "present"}
	out, err := invoke(s.get)
	if err != nil {
		c.Status = failOrWarn(s.critical)
		c.Detail = unreachableDetail(s.name, s.needs, err)
		return c
	}
	c.Found = s.parse(out)
	c.Status = StatusOK
	return c
}

// fanotifyCheck is a real syscall attempt, not a capability read — the kernel
// can refuse fanotify for reasons a capability mask does not show.
func fanotifyCheck(d Deps) Check {
	c := Check{Name: "fanotify", Required: "supported"}
	if d.FanotifySupported == nil {
		c.Found = "unknown"
		c.Status = StatusFail
		c.Detail = "fanotify support could not be probed"
		return c
	}
	err := d.FanotifySupported()
	if err == nil {
		c.Found = "supported"
		c.Status = StatusOK
		return c
	}
	c.Status = StatusFail
	switch {
	case errors.Is(err, syscall.EPERM), errors.Is(err, syscall.EACCES):
		// The distinction this issue asks for: denied is not the same as
		// unsupported, and only one of them is fixed by editing the deploy.
		c.Found = "denied"
		c.Detail = "the kernel refused fanotify_init (permission denied) — the probe needs " +
			"CAP_SYS_ADMIN. Without it no drive-wake events are captured at all"
	case errors.Is(err, syscall.ENOSYS):
		c.Found = "unsupported"
		c.Detail = "this kernel does not implement fanotify — the probe cannot capture drive-wake events"
	default:
		c.Found = "error"
		c.Detail = fmt.Sprintf("fanotify_init failed (%v) — the probe cannot capture drive-wake events", err)
	}
	return c
}

// devicesCheck reports DEVICES entries the probe cannot use — malformed ones,
// and well-formed ones that name nothing on this host. Both are silent today:
// a malformed entry is refused at the exec boundary once per poll tick, and an
// unresolvable one logs at Debug, so either way the drive just never appears.
//
// Graded warn, never fail: a bad entry costs you the drives it names, not the
// probe. Returns ok=false when no allowlist is set — nothing to check.
func devicesCheck(d Deps) (Check, bool) {
	if len(d.Devices) == 0 {
		return Check{}, false
	}
	c := Check{
		Name:     "devices",
		Required: "every DEVICES entry is valid and exists",
		Found:    fmt.Sprintf("%d configured", len(d.Devices)),
	}

	var malformed, missing []string
	for _, dev := range d.Devices {
		if err := hostcmd.ValidateDevice(dev); err != nil {
			malformed = append(malformed, dev)
			continue
		}
		if d.PathExists == nil || !d.PathExists(dev) {
			missing = append(missing, dev)
		}
	}
	if len(malformed) == 0 && len(missing) == 0 {
		c.Status = StatusOK
		return c, true
	}

	sort.Strings(malformed)
	sort.Strings(missing)
	c.Status = StatusWarn
	c.Found = fmt.Sprintf("%d of %d unusable", len(malformed)+len(missing), len(d.Devices))

	var parts []string
	if len(malformed) > 0 {
		parts = append(parts, fmt.Sprintf("not usable device paths (expected /dev/… — e.g. /dev/sda "+
			"or /dev/disk/by-id/…): %s", strings.Join(malformed, ", ")))
	}
	if len(missing) > 0 {
		parts = append(parts, fmt.Sprintf("do not exist on this host: %s", strings.Join(missing, ", ")))
	}
	c.Detail = "these DEVICES entries will be silently absent from monitoring — " +
		strings.Join(parts, "; ") + ". Check for typos, or for by-id names that changed"
	return c, true
}

// NoMonitoredDevicesCheck reports that the probe has nothing to monitor: pool
// discovery found no ZFS members and no DEVICES allowlist supplied any.
//
// This cannot be part of Run because it is only knowable *after* discovery,
// which itself only runs once preflight has passed. Callers append it with
// Report.Add.
func NoMonitoredDevicesCheck(discoveryFailed bool) Check {
	c := Check{
		Name:     "monitored_devices",
		Required: "at least one",
		Found:    "none",
		Status:   StatusFail,
	}
	if discoveryFailed {
		c.Detail = "pool discovery could not run and no DEVICES allowlist is set, so the probe " +
			"has nothing to monitor. Fix the failing checks above, or set DEVICES explicitly"
		return c
	}
	c.Detail = "no ZFS member devices were found and no DEVICES allowlist is set. Import a pool " +
		"and restart the probe, or set DEVICES to the drives you want monitored"
	return c
}

// Add appends a check and re-derives OK, for results that are only knowable
// after Run (see NoMonitoredDevicesCheck).
func (r *Report) Add(c Check) {
	r.Checks = append(r.Checks, c)
	if c.Status == StatusFail {
		r.OK = false
	}
}

// invoke calls a getter, treating a nil one as unavailable rather than panicking
// — Deps is a plain struct and a caller may legitimately leave a field unset.
func invoke(get func() ([]byte, error)) ([]byte, error) {
	if get == nil {
		return nil, errors.New("not probed")
	}
	return get()
}

func failOrWarn(critical bool) string {
	if critical {
		return StatusFail
	}
	return StatusWarn
}

// unreachableDetail turns a host-command failure into a remediation. The two
// #149 sentinels have opposite fixes, and the namespace one is worth calling
// out as global: if it trips for one binary it has tripped for all of them, and
// an operator chasing "install zfs" would be chasing the wrong thing.
func unreachableDetail(name, needs string, err error) string {
	switch {
	case errors.Is(err, hostcmd.ErrHostNamespace):
		return fmt.Sprintf("cannot reach the host to run %s — the probe needs pid: host and "+
			"CAP_SYS_ADMIN. Every host command is failing, not just this one", name)
	case errors.Is(err, hostcmd.ErrHostBinaryNotFound):
		return fmt.Sprintf("the host does not provide %s — %s. Install it on the host "+
			"(the probe image deliberately does not bundle it)", name, needs)
	default:
		return fmt.Sprintf("%s could not be run (%v) — %s", name, err, needs)
	}
}

func firstLine(out []byte) string {
	line, _, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
	return line
}
