package preflight

import (
	"errors"
	"fmt"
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
	if deps.FanotifyFallback {
		check.Required = "for fallback"
	}
	failure := StatusFail
	if deps.FanotifyFallback {
		failure = StatusWarn
	}
	if deps.FanotifySupported == nil {
		check.Found = "unknown"
		check.Status = failure
		check.Detail = "fanotify support could not be probed"
		return check
	}
	err := deps.FanotifySupported()
	if err == nil {
		check.Found = "supported"
		check.Status = StatusOK
		return check
	}
	check.Status = failure
	if deps.FanotifyFallback {
		check.Found = "unavailable"
		check.Detail = fmt.Sprintf("fanotify_init failed (%v). The probe can use eBPF, but fanotify fallback is unavailable", err)
		return check
	}
	switch {
	case errors.Is(err, syscall.EPERM), errors.Is(err, syscall.EACCES):
		check.Found = "denied"
		check.Detail = "the kernel refused fanotify_init (permission denied). The probe needs " +
			"CAP_SYS_ADMIN. Without it no drive-wake events are captured at all"
	case errors.Is(err, syscall.ENOSYS):
		check.Found = "unsupported"
		check.Detail = "this kernel does not implement fanotify, so the probe cannot capture drive-wake events"
	default:
		check.Found = "error"
		check.Detail = fmt.Sprintf("fanotify_init failed (%v), so the probe cannot capture drive-wake events", err)
	}
	return check
}

// DiscoveryCause is why discovery has no members, which decides the remedy the
// monitored_devices check names.
type DiscoveryCause int

const (
	DiscoveryEmpty      DiscoveryCause = iota // middlewared answered with no ZFS members
	DiscoveryUnanswered                       // middlewared is not reachable yet
	DiscoveryRejected                         // no key, or the key was rejected or lacks a role
)

// NoMonitoredDevicesCheck reports that pool discovery found no ZFS members. It
// cannot be part of Run because it is only knowable *after* discovery, which
// itself only runs once preflight has passed; callers append it with Report.Add.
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
			"at the configured host. TrueNAS restarts middlewared on " +
			"every system update and the probe reconnects on its own; if this persists, check that the " +
			"TrueNAS web interface is up. Monitoring starts without a restart once it answers"
		return check
	case DiscoveryRejected:
		check.Detail = "pool membership comes from middlewared (disk.query), which has not answered. " +
			"Check the TrueNAS API key on the setup page; monitoring starts without a restart once it works"
		return check
	}
	check.Detail = "middlewared reports no ZFS member devices. Import a pool, which is picked up " +
		"without a restart"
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
		return fmt.Sprintf("cannot reach the host to run %s. The probe needs pid: host, "+
			"CAP_SYS_ADMIN, CAP_SYS_PTRACE and apparmor:unconfined. Every host command is failing, not just this one", name)
	case errors.Is(err, hostcmd.ErrHostBinaryNotFound):
		return fmt.Sprintf("the host does not provide %s (%s). Install it on the host "+
			"(the probe image deliberately does not bundle it)", name, needs)
	default:
		return fmt.Sprintf("%s could not be run (%v): %s", name, err, needs)
	}
}
