package hostcmd

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
)

// nsenter ships in the image, so exec always succeeds and every host-side
// fault arrives as an ExitError. These sentinels recover the distinctions that
// exit status alone loses; each has a different remediation, so callers match
// them with errors.Is rather than parsing stderr.
var (
	// ErrHostBinaryNotFound means nsenter entered the host namespace but the
	// host does not provide the requested binary.
	ErrHostBinaryNotFound = errors.New("host binary not found")
	// ErrHostNamespace means nsenter could not enter PID 1's mount namespace,
	// so *every* host command is failing, not just this one.
	ErrHostNamespace = errors.New("cannot enter host mount namespace")
	// ErrHostTimeout means the command ran past its time limit and was killed
	// (#212) — typically a drive retrying in the kernel. One device is
	// unreadable this tick; the probe is not down.
	ErrHostTimeout = errors.New("host command timed out")
)

// nsenterDiagnostic returns the detail from the first line nsenter itself
// emitted. Matching a per-line prefix rather than searching the whole blob
// keeps a target binary that merely mentions nsenter in its own output from
// being relabelled a deployment fault — which matters most on the combined
// path, where the target's stdout is folded in too.
func nsenterDiagnostic(output string) (string, bool) {
	for _, line := range strings.Split(output, "\n") {
		if detail, found := strings.CutPrefix(strings.TrimSpace(line), "nsenter: "); found {
			return strings.TrimSpace(detail), true
		}
	}
	return "", false
}

// classifyHostErr maps a failed nsenter invocation onto the sentinels above.
// stderr is passed explicitly because CombinedOutput folds stderr into stdout
// and leaves ExitError.Stderr empty.
//
// Both diagnostics are pinned against real nsenter output
// (test/hostsim/testdata/nsenter), which hostsim's stub now replays rather than
// quoting from the same memory this did.
func classifyHostErr(name string, err error, stderr []byte) error {
	if err == nil {
		return nil
	}
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		// nsenter ships in the image, so failing to run it at all is a build
		// regression rather than a host problem.
		return fmt.Errorf("running nsenter for %q: %w", name, err)
	}

	output := strings.TrimSpace(string(stderr))
	if len(exitErr.Stderr) > 0 {
		output = strings.TrimSpace(string(exitErr.Stderr))
	}
	detail, fromNsenter := nsenterDiagnostic(output)
	if !fromNsenter {
		return err
	}
	switch {
	case strings.Contains(detail, "/proc/1/ns"), strings.Contains(detail, "reassociate to namespace"):
		return fmt.Errorf("%w (probe needs pid:host, CAP_SYS_ADMIN, CAP_SYS_PTRACE and apparmor:unconfined; all host commands will fail): %s",
			ErrHostNamespace, detail)
	case strings.Contains(detail, "failed to execute"), exitErr.ExitCode() == 127:
		return fmt.Errorf("%w: the host must provide %q: %s", ErrHostBinaryNotFound, name, detail)
	}
	return fmt.Errorf("nsenter failed running %q: %s", name, detail)
}

// classifyRunErr checks the deadline first: CommandContext kills the process,
// so a timeout otherwise surfaces as a signal-kill ExitError and reads as the
// target binary failing on its own.
func classifyRunErr(ctx context.Context, name string, err error, stderr []byte) error {
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		if abandoned, ok := errors.AsType[*AbandonedError](err); ok {
			return fmt.Errorf("%w: %q timed out: %w", ErrHostTimeout, name, abandoned)
		}
		return fmt.Errorf("%w: %q timed out", ErrHostTimeout, name)
	}
	return classifyHostErr(name, err, stderr)
}
