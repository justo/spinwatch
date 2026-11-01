// Package hostcmd is the only package in the module that runs external
// binaries; boundary_test.go fails the build if any other imports os/exec, so
// the privileged probe's whole command surface is auditable from one place —
// commands.go lists every command, version.go every version probe, and each
// runs a fixed argv template pinned by TestArgvContract. The two exceptions,
// fanotify and the SG_IO CHECK POWER MODE in drives/sgio_linux.go, are syscalls
// rather than binaries; boundary_test.go pins the second to its one file.
//
// Why each binary comes from the host or the image, and how the two deployment
// faults are classified, is in the `internal/hostcmd` row of
// src/probe/CLAUDE.md.
package hostcmd

import (
	"context"
	"os"
	"os/exec"
	"time"
)

// hostCommand runs the host's own copy of name, in the host's mount namespace,
// against the host's libraries. pid:host makes PID 1 the host's init, so
// nsenter can enter it. Only the bundled smartctl runs directly.
func hostCommand(ctx context.Context, name string, args ...string) *exec.Cmd {
	nsenterArgs := append([]string{"--target", "1", "--mount", "--", name}, args...)
	return withWaitLimit(exec.CommandContext(ctx, "nsenter", nsenterArgs...))
}

// Killing the process is not enough: Output and CombinedOutput wait for
// stdout/stderr to close, and a grandchild holding those pipes open extends the
// hang for its full original duration. Note the ceiling — a process in
// uninterruptible sleep (D state, what a drive retrying a bad sector produces)
// survives even SIGKILL, so this bounds our waiting, not the process.
const waitDelay = 2 * time.Second

func withWaitLimit(cmd *exec.Cmd) *exec.Cmd {
	cmd.WaitDelay = waitDelay
	return cmd
}

// Per-command limits (#212). One drive hanging on SCSI retries would otherwise
// block its smartctl forever, stalling GET /drives and going stale for *every*
// drive until drive_vanished fires for the whole pool. Each is generous against
// a healthy call (milliseconds) and tight against the 30s poll interval.
// Vars, not consts, so tests can shorten them.
//
// UNVALIDATED(#284): every figure here was reasoned about, none measured. The
// real latency distribution of these calls on a full array — a spinning-up
// drive, a zpool status on a degraded pool — has never been recorded.
var (
	timeoutSmartctl   = 10 * time.Second
	timeoutHdparm     = 10 * time.Second
	timeoutZpool      = 15 * time.Second
	timeoutJournalctl = 20 * time.Second
	timeoutSmbstatus  = 10 * time.Second
	timeoutVersion    = 10 * time.Second
	// timeoutOpenSeaChest is longer than the polled commands above: it is never
	// on a per-tick budget (#238 — on-demand only), and scanning EPC mode pages
	// is slower than a SMART round trip.
	timeoutOpenSeaChest = 20 * time.Second
)

// SPINWATCH_SMARTCTL_TIMEOUT lets packages above this one exercise the timeout
// path without importing os/exec, which boundary_test.go forbids.
func smartctlTimeout() time.Duration {
	if override := os.Getenv("SPINWATCH_SMARTCTL_TIMEOUT"); override != "" {
		if parsed, err := time.ParseDuration(override); err == nil && parsed > 0 {
			return parsed
		}
	}
	return timeoutSmartctl
}

// runHost captures stdout only; use it where stdout is parsed.
func runHost(ctx context.Context, name string, cmd *exec.Cmd) ([]byte, error) {
	out, err := cmd.Output()
	return out, classifyRunErr(ctx, name, err, nil)
}

// runHostCombined merges stderr into stdout; use it where the target binary
// writes meaningful output to stderr.
func runHostCombined(ctx context.Context, name string, cmd *exec.Cmd) ([]byte, error) {
	out, err := cmd.CombinedOutput()
	return out, classifyRunErr(ctx, name, err, out)
}
