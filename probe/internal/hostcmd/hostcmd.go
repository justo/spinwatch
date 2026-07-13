// Package hostcmd is the single, authoritative location for every external
// binary the probe executes on the host.
//
// The probe runs with the highest-privilege container profile we ship
// (CAP_SYS_ADMIN + CAP_SYS_RAWIO + pid:host + /dev + /mnt), so the complete
// answer to "what can this process run on the host?" must be auditable from one
// place. Every os/exec call in the module lives here and nowhere else; that
// boundary is enforced by TestNoExecOutsideHostcmd in boundary_test.go.
//
// Every binary the probe can run, and where it comes from:
//
//	smartctl    query drive power state + identity (never wakes a drive)  SmartctlInfo   bundled
//	hdparm      force a drive into standby (needs CAP_SYS_RAWIO)          HdparmStandby  host
//	blkid       enumerate block-device labels/types                       Blkid          host
//	zfs         list mounted datasets                                     ZfsMount       host
//	zpool       read pool maintenance + health state                      ZpoolStatus    host
//	journalctl  read host journal entries in a time window                Journalctl     host
//
// Host binaries run via `nsenter --target 1 --mount` — the host's own binary in
// the host's mount namespace (see hostCommand). This matters most for zfs/zpool:
// they are userland front-ends to the host's zfs.ko kernel module, and only the
// host's copies are guaranteed compatible with it. Bundling our own userland
// (from a rolling Alpine base, against a TrueNAS-pinned module) is a version
// skew waiting to happen, so the image deliberately does not carry zfs or
// hdparm (#147).
//
// smartctl is the deliberate exception: it speaks ATA/SCSI passthrough straight
// to /dev, is coupled to no host state, and our power-state detection needs
// smartmontools >= 7.5 (power_mode.name) — newer than TrueNAS ships. So a
// pinned smartctl is bundled in the image and run directly.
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

// hostCommand builds an exec.Cmd that runs name in the host's mount namespace:
//
//	nsenter --target 1 --mount -- <name> <args...>
//
// The probe container runs with pid:host, so PID 1 is the host's init and
// nsenter (from util-linux, bundled in the image) can enter its mount
// namespace. There the host's own binary resolves with the host's libraries —
// guaranteed compatible with the host's kernel modules and services. Every
// host-provided binary goes through this; only the bundled smartctl runs
// directly.
func hostCommand(name string, args ...string) *exec.Cmd {
	nsenterArgs := append([]string{"--target", "1", "--mount", "--", name}, args...)
	return exec.Command("nsenter", nsenterArgs...)
}

// SmartctlInfo runs (bundled binary, not the host's — see package doc):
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

// HdparmStandby runs the host's `hdparm -y <device>`, sending STANDBY IMMEDIATE
// to the drive. Requires CAP_SYS_RAWIO. Output is captured (combined) so
// callers can surface hdparm's message on failure.
func HdparmStandby(device string) ([]byte, error) {
	return hostCommand("hdparm", "-y", device).CombinedOutput()
}

// Blkid runs the host's `blkid -o export`, raw-probing every block device to
// enumerate labels and filesystem types.
func Blkid() ([]byte, error) {
	return hostCommand("blkid", "-o", "export").Output()
}

// ZfsMount runs the host's `zfs mount -j`, returning the live mountpoint table
// as JSON. Must be the host's binary: the zfs userland has to match the loaded
// zfs.ko (see package doc).
func ZfsMount() ([]byte, error) {
	return hostCommand("zfs", "mount", "-j").Output()
}

// ZpoolStatus runs the host's `zpool status -t <pool>`. Output is combined
// because scan state can appear on stderr depending on the zfs build. Must be
// the host's binary: the zpool userland has to match the loaded zfs.ko (see
// package doc).
func ZpoolStatus(pool string) ([]byte, error) {
	return hostCommand("zpool", "status", "-t", pool).CombinedOutput()
}

// Journalctl runs the host's journalctl in the host's mount namespace:
//
//	journalctl --since <since> --until <until> --output json --no-pager
//
// returning newline-delimited JSON journal records in the window — one object
// per line. Used to correlate drive wakes with host-daemon activity (smartd,
// middlewared, zed, smbd, …) that touches a disk without any userspace file op.
// Reading the journal never wakes a drive.
//
// The probe image is Alpine (no systemd, so no in-container journalctl); the
// host's binary is the only one that can read the host journal. Bounds use
// journalctl's expected local layout ("2006-01-02 15:04:05").
func Journalctl(since, until time.Time) ([]byte, error) {
	const layout = "2006-01-02 15:04:05"
	return hostCommand(
		"journalctl",
		"--since", since.Format(layout),
		"--until", until.Format(layout),
		"--output", "json",
		"--no-pager",
	).Output()
}
