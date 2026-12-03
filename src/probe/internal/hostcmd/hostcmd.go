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
// src/probe/AGENTS.md.
package hostcmd

import (
	"context"
	"fmt"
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
// hang for its full original duration. WaitDelay does not bound a process in
// uninterruptible sleep (D state), which ignores SIGKILL; boundedRun does.
const waitDelay = 2 * time.Second

// abandonAfter is how long past the deadline boundedRun waits before giving up
// on a process it cannot reap. A var so tests can shorten it.
var abandonAfter = waitDelay + time.Second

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

// runHost captures stdout only; use it where stdout is parsed.
func runHost(ctx context.Context, name string, cmd *exec.Cmd) ([]byte, error) {
	out, err := boundedRun(ctx, cmd.Output)
	return out, classifyRunErr(ctx, name, err, nil)
}

// runHostCombined merges stderr into stdout; use it where the target binary
// writes meaningful output to stderr.
func runHostCombined(ctx context.Context, name string, cmd *exec.Cmd) ([]byte, error) {
	out, err := boundedRun(ctx, cmd.CombinedOutput)
	return out, classifyRunErr(ctx, name, err, out)
}

// boundedRun returns by ctx's deadline plus abandonAfter even when run cannot:
// Wait reaps the child before WaitDelay applies, so a child in D state blocks it
// until the kernel lets go (#614). An abandoned run is reaped by its goroutine.
func boundedRun(ctx context.Context, run func() ([]byte, error)) ([]byte, error) {
	type result struct {
		out []byte
		err error
	}
	done := make(chan result, 1)
	reaped := make(chan struct{})
	go func() {
		out, err := run()
		done <- result{out, err}
		close(reaped)
	}()
	select {
	case r := <-done:
		return r.out, r.err
	case <-ctx.Done():
	}
	select {
	case r := <-done:
		return r.out, r.err
	case <-time.After(abandonAfter):
		return nil, &AbandonedError{Reaped: reaped, after: abandonAfter, err: ctx.Err()}
	}
}

// AbandonedError is a run boundedRun stopped waiting for. The child may still
// hold the kernel resource it hung on; Reaped closes once it is gone, so a
// caller can hold off starting another against the same target.
type AbandonedError struct {
	Reaped <-chan struct{}
	after  time.Duration
	err    error
}

func (e *AbandonedError) Error() string {
	return fmt.Sprintf("process not reaped %v after it was killed; abandoned: %v", e.after, e.err)
}

func (e *AbandonedError) Unwrap() error { return e.err }
