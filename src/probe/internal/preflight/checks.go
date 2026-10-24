package preflight

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"syscall"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

type presenceSpec struct {
	name     string
	critical bool
	get      func() ([]byte, error)
	parse    func([]byte) string
	needs    string
}

// presenceCheck grades a tool that only has to exist — no version floor is
// known to matter for it.
func presenceCheck(spec presenceSpec) Check {
	check := Check{Name: spec.name, Required: "present"}
	out, err := invoke(spec.get)
	if err != nil {
		check.Status = failOrWarn(spec.critical)
		check.Detail = unreachableDetail(spec.name, spec.needs, err)
		return check
	}
	check.Found = spec.parse(out)
	check.Status = StatusOK
	return check
}

// fanotifyCheck is a real syscall attempt, not a capability read — the kernel
// can refuse fanotify for reasons a capability mask does not show. Denied and
// unsupported are kept apart because only one of them is fixed by editing the
// deploy.
func fanotifyCheck(deps Deps) Check {
	check := Check{Name: "fanotify", Required: "supported"}
	if deps.FanotifySupported == nil {
		check.Found = "unknown"
		check.Status = StatusFail
		check.Detail = "fanotify support could not be probed"
		return check
	}
	err := deps.FanotifySupported()
	if err == nil {
		check.Found = "supported"
		check.Status = StatusOK
		return check
	}
	check.Status = StatusFail
	switch {
	case errors.Is(err, syscall.EPERM), errors.Is(err, syscall.EACCES):
		check.Found = "denied"
		check.Detail = "the kernel refused fanotify_init (permission denied) — the probe needs " +
			"CAP_SYS_ADMIN. Without it no drive-wake events are captured at all"
	case errors.Is(err, syscall.ENOSYS):
		check.Found = "unsupported"
		check.Detail = "this kernel does not implement fanotify — the probe cannot capture drive-wake events"
	default:
		check.Found = "error"
		check.Detail = fmt.Sprintf("fanotify_init failed (%v) — the probe cannot capture drive-wake events", err)
	}
	return check
}

// devicesCheck reports DEVICES entries the probe cannot use. Both kinds are
// otherwise silent — a malformed entry is refused at the exec boundary once per
// poll tick, an unresolvable one logs at Debug — so either way the drive just
// never appears. Graded warn, never fail: a bad entry costs you the drives it
// names, not the probe. configured is false when no allowlist is set.
func devicesCheck(deps Deps) (check Check, configured bool) {
	if len(deps.Devices) == 0 {
		return Check{}, false
	}
	check = Check{
		Name:     "devices",
		Required: "every DEVICES entry is valid and exists",
		Found:    fmt.Sprintf("%d configured", len(deps.Devices)),
	}

	var malformed, missing []string
	for _, device := range deps.Devices {
		if err := hostcmd.ValidateDevice(device); err != nil {
			malformed = append(malformed, device)
			continue
		}
		if deps.PathExists == nil || !deps.PathExists(device) {
			missing = append(missing, device)
		}
	}
	if len(malformed) == 0 && len(missing) == 0 {
		check.Status = StatusOK
		return check, true
	}

	sort.Strings(malformed)
	sort.Strings(missing)
	check.Status = StatusWarn
	check.Found = fmt.Sprintf("%d of %d unusable", len(malformed)+len(missing), len(deps.Devices))

	var reasons []string
	if len(malformed) > 0 {
		reasons = append(reasons, fmt.Sprintf("not usable device paths (expected /dev/… — e.g. /dev/sda "+
			"or /dev/disk/by-id/…): %s", strings.Join(malformed, ", ")))
	}
	if len(missing) > 0 {
		reasons = append(reasons, fmt.Sprintf("do not exist on this host: %s", strings.Join(missing, ", ")))
	}
	check.Detail = "these DEVICES entries will be silently absent from monitoring — " +
		strings.Join(reasons, "; ") + ". Check for typos, or for by-id names that changed"
	return check, true
}

// DiscoveryCause is why discovery has no members, which decides the remedy the
// monitored_devices check names.
type DiscoveryCause int

const (
	DiscoveryEmpty      DiscoveryCause = iota // middlewared answered with no ZFS members
	DiscoveryUnanswered                       // middlewared is not reachable yet
	DiscoveryRejected                         // no key, or the key was rejected or lacks a role
)

// NoMonitoredDevicesCheck reports that pool discovery found no ZFS members and
// no DEVICES allowlist supplied any. It cannot be part of Run because it is
// only knowable *after* discovery, which itself only runs once preflight has
// passed; callers append it with Report.Add.
func NoMonitoredDevicesCheck(cause DiscoveryCause) Check {
	check := Check{
		Name:     "monitored_devices",
		Required: "at least one",
		Found:    "none",
		Status:   StatusFail,
	}
	switch cause {
	case DiscoveryUnanswered:
		// Not the key: a 25.10 key survives the upgrade to 27, but the first boot can
		// leave the web server down for minutes (#353), and this text must not send
		// the operator off to replace a working key.
		check.Detail = "pool membership comes from middlewared (disk.query), which is not answering " +
			"at the configured host, and no DEVICES allowlist is set. TrueNAS restarts middlewared on " +
			"every system update and the probe reconnects on its own; if this persists, check that the " +
			"TrueNAS web interface is up. Monitoring starts without a restart once it answers"
		return check
	case DiscoveryRejected:
		check.Detail = "pool membership comes from middlewared (disk.query), which has not answered, " +
			"and no DEVICES allowlist is set. Check the TrueNAS API key on the setup page, or set " +
			"DEVICES; monitoring starts without a restart once either works"
		return check
	}
	check.Detail = "middlewared reports no ZFS member devices and no DEVICES allowlist is set. Import " +
		"a pool, which is picked up without a restart, or set DEVICES to the drives you want monitored"
	return check
}

// invoke treats a nil getter as unavailable rather than panicking — Deps is a
// plain struct and a caller may legitimately leave a field unset.
func invoke(get func() ([]byte, error)) ([]byte, error) {
	if get == nil {
		return nil, errors.New("not probed")
	}
	return get()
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
