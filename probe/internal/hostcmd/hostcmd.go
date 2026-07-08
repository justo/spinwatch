// Package hostcmd is the single, authoritative location for every external
// binary the probe executes on the host.
//
// The probe runs with the highest-privilege container profile we ship
// (CAP_SYS_ADMIN + CAP_SYS_RAWIO + pid:host + /dev + /mnt), so the complete
// answer to "what can this process run on the host?" must be auditable from one
// place. Every os/exec call in the module lives here and nowhere else; that
// boundary is enforced by TestNoExecOutsideHostcmd in boundary_test.go.
//
// Every binary the probe can run on the host:
//
//	smartctl    query drive power state + identity (never wakes a drive)  SmartctlInfo
//	hdparm      force a drive into standby (needs CAP_SYS_RAWIO)          HdparmStandby
//	blkid       enumerate block-device labels/types                       Blkid
//	zfs         list mounted datasets                                     ZfsMount
//	zpool       read pool maintenance + health state                      ZpoolStatus
//	journalctl  read host journal entries in a time window                Journalctl
//
// One privileged operation necessarily lives outside this package: the fanotify
// listener in internal/events/capture uses raw CAP_SYS_ADMIN syscalls
// (fanotify_init / fanotify_mark) that cannot be reduced to a one-shot command.
// That is the only other host-privilege boundary, and it is documented in
// internal/events/capture/fanotify_linux.go.
package hostcmd

import (
	"errors"
	"os/exec"
	"time"
)

// SmartctlInfo runs:
//
//	smartctl --json --nocheck=standby --device=sat --info <device>
//
// and returns smartctl's raw JSON output together with the process exit code.
// --nocheck=standby guarantees the call answers from cached registers and never
// spins up a sleeping drive.
//
// smartctl encodes drive state in its exit status (bit 1 = drive in standby), so
// a non-zero exit code is not necessarily a failure — callers interpret exitCode
// themselves (see drives.State / drives.Inventory). A non-nil err means the
// binary could not be run at all; in that case exitCode is 0.
func SmartctlInfo(device string) (out []byte, exitCode int, err error) {
	out, err = exec.Command("smartctl", "--json", "--nocheck=standby", "--device=sat", "--info", device).Output()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return out, exitErr.ExitCode(), nil
		}
		return out, 0, err
	}
	return out, 0, nil
}

// HdparmStandby runs `hdparm -y <device>`, sending STANDBY IMMEDIATE to the
// drive. Requires CAP_SYS_RAWIO. Output is captured (combined) so callers can
// surface hdparm's message on failure.
func HdparmStandby(device string) ([]byte, error) {
	return exec.Command("hdparm", "-y", device).CombinedOutput()
}

// Blkid runs `blkid -o export`, raw-probing every block device to enumerate
// labels and filesystem types.
func Blkid() ([]byte, error) {
	return exec.Command("blkid", "-o", "export").Output()
}

// ZfsMount runs `zfs mount -j`, returning the live mountpoint table as JSON.
func ZfsMount() ([]byte, error) {
	return exec.Command("zfs", "mount", "-j").Output()
}

// ZpoolStatus runs `zpool status -t <pool>`. Output is combined because scan
// state can appear on stderr depending on the zfs build.
func ZpoolStatus(pool string) ([]byte, error) {
	return exec.Command("zpool", "status", "-t", pool).CombinedOutput()
}

// Journalctl runs, in the host's mount namespace:
//
//	nsenter --target 1 --mount -- journalctl \
//	  --since <since> --until <until> --output json --no-pager
//
// returning newline-delimited JSON journal records in the window — one object
// per line. Used to correlate drive wakes with host-daemon activity (smartd,
// middlewared, zed, smbd, …) that touches a disk without any userspace file op.
// Reading the journal never wakes a drive.
//
// The probe image is Alpine (no systemd, so no in-container journalctl), but the
// container is privileged with pid:host, so nsenter into PID 1's mount namespace
// runs the host's own journalctl against the host journal — the standard way a
// privileged sidecar reads journald. nsenter ships with util-linux, already in
// the image. Bounds use journalctl's expected local layout ("2006-01-02 15:04:05").
func Journalctl(since, until time.Time) ([]byte, error) {
	const layout = "2006-01-02 15:04:05"
	return exec.Command(
		"nsenter", "--target", "1", "--mount", "--",
		"journalctl",
		"--since", since.Format(layout),
		"--until", until.Format(layout),
		"--output", "json",
		"--no-pager",
	).Output()
}
