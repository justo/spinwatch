package hostcmd

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"time"
)

// One builder per host operation, each a fixed argv template pinned by
// TestArgvContract — new commands must be added as builders so any change to
// what the probe can run shows up in that test's diff.

func smartctlInfoCmd(ctx context.Context, device string) *exec.Cmd {
	return withWaitLimit(exec.CommandContext(ctx, "smartctl", "--json", "--nocheck=standby", "--device=sat", "--info", device))
}

func hdparmStandbyCmd(ctx context.Context, device string) *exec.Cmd {
	return hostCommand(ctx, "hdparm", "-y", device)
}

func zpoolStatusCmd(ctx context.Context, pool string) *exec.Cmd {
	// -LP resolves vdev symlinks to full device nodes (/dev/sda1) instead of
	// the partition UUIDs TrueNAS names them by; without it a faulted member
	// cannot be matched to a drive (#209).
	return hostCommand(ctx, "zpool", "status", "-LP", "-t", pool)
}

func zpoolEventsFollowCmd(ctx context.Context) *exec.Cmd {
	// Never -c: it clears the ring for every other reader, zed included.
	return hostCommand(ctx, "zpool", "events", "-f", "-v")
}

func openSeaChestEPCCmd(ctx context.Context, sgDevice string) *exec.Cmd {
	return hostCommand(ctx, "openSeaChest_PowerControl", "-d", sgDevice, "--showEPCSettings")
}

func smbstatusCmd(ctx context.Context) *exec.Cmd {
	return hostCommand(ctx, "smbstatus", "-j")
}

func zfsGetAtimeCmd(ctx context.Context, pools []string) *exec.Cmd {
	args := []string{"get", "-H", "-p", "-r", "-t", "filesystem", "-o", "name,property,value,source", "atime,relatime"}
	return hostCommand(ctx, "zfs", append(args, pools...)...)
}

// Epoch bounds, because a zoneless local time is read in the host's zone, not
// the container's, and a non-UTC NAS would query hours off its window.
// UNVALIDATED(#278): `@<seconds>` per systemd.time(7), never run on TrueNAS. If
// rejected, handleJournal serves every window empty: journal causes vanish silently.
func journalctlCmd(ctx context.Context, since, until time.Time) *exec.Cmd {
	end := until.Unix()
	if until.After(time.Unix(end, 0)) {
		end++
	}
	return hostCommand(
		ctx,
		"journalctl",
		"--since", "@"+strconv.FormatInt(since.Unix(), 10),
		"--until", "@"+strconv.FormatInt(end, 10),
		"--output", "json",
		"--no-pager",
	)
}

// SmartctlInfo returns smartctl's raw JSON identity output for one device, plus
// its exit code. --nocheck=standby never spins up a sleeping drive, but on an
// awake one --info sends IDENTIFY DEVICE, which restarts some drives' idle
// timers, so drives.IdentityCache calls it rarely and never per tick (#407).
//
// A non-zero exitCode is not a failure: smartctl encodes drive state in its
// exit status (bit 1 = standby), so callers interpret it themselves — see
// drives.Inventory. A non-nil err means the binary could not be run at all,
// and exitCode is then 0.
func SmartctlInfo(device string) (out []byte, exitCode int, err error) {
	if err := ValidateDevice(device); err != nil {
		return nil, 0, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), smartctlTimeout())
	defer cancel()
	out, err = smartctlInfoCmd(ctx, device).Output()
	if err != nil {
		// A timed-out command is not a drive state; reporting it as one would
		// let a non-responsive drive read as healthy (#211).
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return out, 0, fmt.Errorf("%w: smartctl on %s", ErrHostTimeout, device)
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return out, exitErr.ExitCode(), nil
		}
		return out, 0, err
	}
	return out, 0, nil
}

// HdparmStandby sends STANDBY IMMEDIATE to the drive. This is the only
// mutating command in the package, and it needs CAP_SYS_RAWIO — deploying
// without that capability makes the probe provably unable to change drive
// state, because the kernel refuses the call.
func HdparmStandby(device string) ([]byte, error) {
	if err := ValidateDevice(device); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeoutHdparm)
	defer cancel()
	return runHostCombined(ctx, "hdparm", hdparmStandbyCmd(ctx, device))
}

// ZpoolStatus returns one pool's maintenance and health state. Output is
// combined because scan state lands on stderr on some zfs builds.
func ZpoolStatus(pool string) ([]byte, error) {
	if err := validatePool(pool); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeoutZpool)
	defer cancel()
	return runHostCombined(ctx, "zpool", zpoolStatusCmd(ctx, pool))
}

// ZpoolEventsFollow streams the kernel zevent ring to onLine, replaying its
// current contents first, until ctx is cancelled or zpool exits. No timeout:
// it is the one long-lived host command, and the caller owns restarts (#227).
func ZpoolEventsFollow(ctx context.Context, onLine func(string)) error {
	return followLines(ctx, "zpool", zpoolEventsFollowCmd, onLine)
}

// ZfsGetAtime reads atime and relatime with their source for every filesystem
// under the given pools (#77). Stdout only: a dataset destroyed mid-walk is
// reported on stderr and must not reach the parser as a row.
func ZfsGetAtime(pools []string) ([]byte, error) {
	if len(pools) == 0 {
		return nil, errors.New("zfs get: no pools")
	}
	for _, pool := range pools {
		if err := validatePool(pool); err != nil {
			return nil, err
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeoutZpool)
	defer cancel()
	return runHost(ctx, "zfs", zfsGetAtimeCmd(ctx, pools))
}

// OpenSeaChestEPC reads a drive's real EPC timers via its SCSI generic handle
// (sgDevice, e.g. /dev/sg3 — not the block device). On-demand only, gated by
// callers on the drive's current power state (#238); see internal/drives row.
func OpenSeaChestEPC(sgDevice string) ([]byte, error) {
	if err := ValidateDevice(sgDevice); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeoutOpenSeaChest)
	defer cancel()
	return runHostCombined(ctx, "openSeaChest_PowerControl", openSeaChestEPCCmd(ctx, sgDevice))
}

// Journalctl returns newline-delimited JSON journal records in the window, one
// object per line. It correlates drive wakes with host-daemon activity (cron,
// middlewared, zed, smbd, …) that touches a disk without any userspace file op,
// and reading the journal never wakes a drive.
//
// The probe image is Alpine with no systemd, so only the host's binary can read
// the host journal.
func Journalctl(since, until time.Time) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeoutJournalctl)
	defer cancel()
	return runHost(ctx, "journalctl", journalctlCmd(ctx, since, until))
}

// Smbstatus returns Samba's own view of current SMB sessions, tree connects and
// open files as JSON (#239). Sampled at wake time, never per tick: it is the
// server's answer to "which client is doing this", which survives the comm
// truncation that costs us the address on an smbd attribution.
//
// No section flag is passed. Restricting the output is a per-build flag question
// we cannot settle from here, and the unrestricted form is the one shape every
// smbstatus emits.
func Smbstatus() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeoutSmbstatus)
	defer cancel()
	return runHost(ctx, "smbstatus", smbstatusCmd(ctx))
}
