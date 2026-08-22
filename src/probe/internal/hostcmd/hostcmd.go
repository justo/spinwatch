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
// Each host binary also has a version probe (ZfsVersion, BlkidVersion, …) used
// once at startup by internal/preflight. They print a banner and exit, touching
// no device — note `blkid -V` rather than plain `blkid`, which raw-probes every
// block device and must stay off the startup path. smartctl has no version
// probe: it is bundled and pinned by our own Dockerfile, so preflight does not
// check it (see the internal/preflight package doc).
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
// Failure contract: because nsenter is always present in the image, a missing
// host binary no longer surfaces as exec.ErrNotFound — exec succeeds and the
// failure arrives as an ExitError from nsenter. Host wrappers therefore
// classify the two deployment faults into sentinel errors callers can match
// with errors.Is: ErrHostBinaryNotFound (the host lacks the tool) and
// ErrHostNamespace (no pid:host / CAP_SYS_ADMIN, so every host command is
// failing). Callers must not discard these silently — a probe that cannot
// reach the host is not a probe that found nothing.
//
// Safety contract: every command here is read-only except HdparmStandby (the
// deliberate force-standby write path, gated by CAP_SYS_RAWIO). Each wrapper
// executes a fixed argv template — TestArgvContract pins the exact command
// lines, so any change to what the probe can run must show up in that test's
// diff. The only caller-supplied values (device path, pool name) are validated
// here at the exec boundary so they can never be parsed as flags by a host
// binary running as host root.
//
// One privileged operation necessarily lives outside this package: the fanotify
// listener in internal/events/capture uses raw CAP_SYS_ADMIN syscalls
// (fanotify_init / fanotify_mark) that cannot be reduced to a one-shot command.
// That is the only other host-privilege boundary, and it is documented in
// internal/events/capture/fanotify_linux.go.
package hostcmd

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// devicePattern matches the block-device paths the probe manages. It must
// cover every form a DEVICES allowlist entry can legitimately take, not just
// the flat kernel names:
//
//	/dev/sda, /dev/nvme0n1p1                    kernel names
//	/dev/disk/by-id/ata-ST4000VN008_ABC123      stable by-id (recommended)
//	/dev/disk/by-path/pci-0000:00:17.0-ata-1    by-path
//	/dev/mapper/luks-abc                        device-mapper
//
// The guarantee is not "flat path" but "cannot be misread by a host binary":
// every segment must start alphanumeric, which rules out option-like strings
// (-y, --flag) and `..` traversal, and the charset excludes whitespace and
// shell metacharacters. Nesting under /dev is allowed because the kernel's own
// stable-name symlinks live there.
var devicePattern = regexp.MustCompile(`^/dev/[A-Za-z0-9][A-Za-z0-9_.:+-]*(?:/[A-Za-z0-9][A-Za-z0-9_.:+-]*)*$`)

// poolPattern matches valid ZFS pool names: ZFS requires them to begin with a
// letter and allows alphanumerics plus `_ - . :`. The leading-letter anchor
// also guarantees a pool name can never be parsed as a flag.
var poolPattern = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_.:-]*$`)

// ValidateDevice reports whether device is a path this package is willing to
// hand to a host binary running as host root. Exported so a DEVICES allowlist
// can be rejected once at startup: without that, a malformed entry is caught
// here on every poll tick instead, and the drive it names just never appears.
func ValidateDevice(device string) error {
	if !devicePattern.MatchString(device) {
		return fmt.Errorf("invalid device path %q", device)
	}
	return nil
}

func validPool(pool string) error {
	if !poolPattern.MatchString(pool) {
		return fmt.Errorf("invalid pool name %q", pool)
	}
	return nil
}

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
func hostCommand(ctx context.Context, name string, args ...string) *exec.Cmd {
	nsenterArgs := append([]string{"--target", "1", "--mount", "--", name}, args...)
	return withWaitLimit(exec.CommandContext(ctx, "nsenter", nsenterArgs...))
}

// waitDelay bounds how long Wait blocks after the context has killed the
// process. Killing it is not enough on its own: Output and CombinedOutput wait
// for stdout/stderr to close, and any grandchild that inherited those pipes
// holds them open — so a command whose deadline fired could still block for as
// long as the original hang. WaitDelay closes the pipes and returns instead.
//
// There is a hard ceiling on what any of this can do. A process blocked inside
// a kernel call that cannot be interrupted — "uninterruptible sleep", D state
// in ps, exactly what a drive retrying a bad sector produces — does not die
// even on SIGKILL until that call returns. So a time limit never guarantees the
// process stops. It guarantees *we* stop waiting on it, and the caller gets an
// answer instead of hanging with us.
const waitDelay = 2 * time.Second

// smartctlTimeout is the per-device time limit, overridable via
// SPINWATCH_SMARTCTL_TIMEOUT (a Go duration). The override exists so packages
// above this one can exercise the timeout path without importing os/exec —
// boundary_test.go forbids that — and is ignored when unset or unparseable.
func smartctlTimeout() time.Duration {
	if v := os.Getenv("SPINWATCH_SMARTCTL_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
	}
	return timeoutSmartctl
}

// withWaitLimit caps how long Wait blocks after the process is killed. Every
// command in this package is built through here or through hostCommand, so
// none can outlive its time limit.
func withWaitLimit(cmd *exec.Cmd) *exec.Cmd {
	cmd.WaitDelay = waitDelay
	return cmd
}

// Per-command time limits (#212). Without these a drive that hangs on
// SCSI retries blocks its smartctl indefinitely; handleDrives waits on every
// device, so one sick disk stalls GET /drives forever, core aborts each tick,
// and *every* drive's last_seen_at goes stale until drive_vanished fires for
// the whole pool. A bounded command turns that into "this one drive is
// unreadable", which is both true and survivable.
//
// Limits are generous relative to a healthy call (milliseconds) and tight
// relative to the poll interval (30s default). blkid is the outlier: it
// raw-probes every block device, and runs once at startup rather than per tick.
// Vars rather than consts so tests can shorten them; nothing outside this
// package may change them.
var (
	timeoutSmartctl   = 10 * time.Second
	timeoutHdparm     = 10 * time.Second
	timeoutBlkid      = 60 * time.Second
	timeoutZfsMount   = 15 * time.Second
	timeoutZpool      = 15 * time.Second
	timeoutJournalctl = 20 * time.Second
	timeoutVersion    = 10 * time.Second
)

// Sentinel errors for the two ways a host command can fail before the target
// binary ever runs. Both are deployment faults with different remediations, and
// routing through nsenter is what makes them indistinguishable by exit status
// alone: nsenter is always present in our image, so exec always succeeds and
// every failure arrives as an ExitError. Callers (and the preflight check in
// #33) can match these with errors.Is instead of parsing stderr themselves.
var (
	// ErrHostBinaryNotFound means nsenter entered the host namespace but the
	// host does not provide the requested binary.
	ErrHostBinaryNotFound = errors.New("host binary not found")
	// ErrHostNamespace means nsenter could not enter PID 1's mount namespace
	// at all — the probe is missing pid:host or CAP_SYS_ADMIN, so *every*
	// host command is failing, not just this one.
	ErrHostNamespace = errors.New("cannot enter host mount namespace")
	// ErrHostTimeout means the command ran past its time limit and was killed
	// (#212). Distinct from a command that ran and failed: the target stopped
	// responding — typically a drive retrying in the kernel — so the right
	// response is to report that one device as unreadable for this tick, not to
	// treat the probe as down.
	ErrHostTimeout = errors.New("host command timed out")
)

// nsenterDiagnostic returns the detail from the first line nsenter itself
// emitted — one *prefixed* with "nsenter: ".
//
// Matching per line and by prefix, rather than searching the whole blob for the
// substring, is what keeps a target binary that happens to mention nsenter in
// its own output from being relabelled as a deployment fault. That matters most
// on the runHostCombined path, where the target's stdout is folded in as well.
func nsenterDiagnostic(msg string) (string, bool) {
	for _, line := range strings.Split(msg, "\n") {
		if rest, found := strings.CutPrefix(strings.TrimSpace(line), "nsenter: "); found {
			return strings.TrimSpace(rest), true
		}
	}
	return "", false
}

// classifyHostErr turns a failed nsenter invocation into an actionable error.
//
// nsenter prefixes its own diagnostics with "nsenter: " and exits 127 when it
// cannot exec the target; anything without that prefix came from the target
// binary itself and is returned unchanged. stderr is passed explicitly because
// CombinedOutput folds stderr into stdout and leaves ExitError.Stderr empty.
func classifyHostErr(name string, err error, stderr []byte) error {
	if err == nil {
		return nil
	}
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		// nsenter itself could not be run — it ships in the image, so this is
		// a build regression rather than a host problem.
		return fmt.Errorf("running nsenter for %q: %w", name, err)
	}

	msg := strings.TrimSpace(string(stderr))
	if len(exitErr.Stderr) > 0 {
		msg = strings.TrimSpace(string(exitErr.Stderr))
	}
	if detail, found := nsenterDiagnostic(msg); found {
		switch {
		case strings.Contains(detail, "/proc/1/ns"):
			return fmt.Errorf("%w (probe needs pid:host and CAP_SYS_ADMIN; all host commands will fail): %s",
				ErrHostNamespace, detail)
		case strings.Contains(detail, "failed to execute"), exitErr.ExitCode() == 127:
			return fmt.Errorf("%w: the host must provide %q: %s", ErrHostBinaryNotFound, name, detail)
		}
		return fmt.Errorf("nsenter failed running %q: %s", name, detail)
	}
	return err
}

// runHost runs a host command, capturing stdout and classifying nsenter-level
// failures. Use for commands whose stdout is parsed.
func runHost(ctx context.Context, name string, cmd *exec.Cmd) ([]byte, error) {
	out, err := cmd.Output()
	return out, classifyRunErr(ctx, name, err, nil)
}

// runHostCombined runs a host command with stdout and stderr merged. Use where
// the target binary writes meaningful output to stderr.
func runHostCombined(ctx context.Context, name string, cmd *exec.Cmd) ([]byte, error) {
	out, err := cmd.CombinedOutput()
	return out, classifyRunErr(ctx, name, err, out)
}

// classifyRunErr reports a timed-out command as ErrHostTimeout and otherwise defers
// to classifyHostErr. The deadline is checked first: CommandContext kills the
// process, so the error surfaces as a signal-kill ExitError that would
// otherwise be misread as the target binary failing on its own.
func classifyRunErr(ctx context.Context, name string, err error, stderr []byte) error {
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("%w: %q timed out", ErrHostTimeout, name)
	}
	return classifyHostErr(name, err, stderr)
}

// Command builders. Each returns the fixed argv for one host operation;
// TestArgvContract pins their exact output. Wrappers below add validation and
// execution — new commands must be added as builders so the contract test
// sees them.

func smartctlInfoCmd(ctx context.Context, device string) *exec.Cmd {
	return withWaitLimit(exec.CommandContext(ctx, "smartctl", "--json", "--nocheck=standby", "--device=sat", "--info", device))
}

func hdparmStandbyCmd(ctx context.Context, device string) *exec.Cmd {
	return hostCommand(ctx, "hdparm", "-y", device)
}

func blkidCmd(ctx context.Context) *exec.Cmd {
	return hostCommand(ctx, "blkid", "-o", "export")
}

func zfsMountCmd(ctx context.Context) *exec.Cmd {
	// List mode: `zfs mount` mutates (mounts a dataset) the moment a dataset
	// argument is added. -j with no dataset only prints the mount table.
	return hostCommand(ctx, "zfs", "mount", "-j")
}

func zpoolStatusCmd(ctx context.Context, pool string) *exec.Cmd {
	return hostCommand(ctx, "zpool", "status", "-LP", "-t", pool)
}

func journalctlCmd(ctx context.Context, since, until time.Time) *exec.Cmd {
	const layout = "2006-01-02 15:04:05"
	return hostCommand(
		ctx,
		"journalctl",
		"--since", since.Format(layout),
		"--until", until.Format(layout),
		"--output", "json",
		"--no-pager",
	)
}

// Version-probe builders. Every one of these prints a version string and exits
// — none of them touch a device. blkid in particular is safe to call this way
// on a poll-free startup path: `blkid -V` prints its version and exits without
// the raw block-device probing that makes plain `blkid` a startup-only call.

func zfsVersionCmd(ctx context.Context) *exec.Cmd    { return hostCommand(ctx, "zfs", "version") }
func zpoolVersionCmd(ctx context.Context) *exec.Cmd  { return hostCommand(ctx, "zpool", "version") }
func blkidVersionCmd(ctx context.Context) *exec.Cmd  { return hostCommand(ctx, "blkid", "-V") }
func hdparmVersionCmd(ctx context.Context) *exec.Cmd { return hostCommand(ctx, "hdparm", "-V") }
func journalctlVersionCmd(ctx context.Context) *exec.Cmd {
	return hostCommand(ctx, "journalctl", "--version")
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
	if err := ValidateDevice(device); err != nil {
		return nil, 0, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), smartctlTimeout())
	defer cancel()
	out, err = smartctlInfoCmd(ctx, device).Output()
	if err != nil {
		// A timed-out command is not a drive state. Reporting it as one would let a
		// non-responsive drive read as healthy — see State's standby handling (#211).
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

// HdparmStandby runs the host's `hdparm -y <device>`, sending STANDBY IMMEDIATE
// to the drive. Requires CAP_SYS_RAWIO. Output is captured (combined) so
// callers can surface hdparm's message on failure.
//
// This is the ONLY mutating command in the package — everything else is
// read-only. Deploying without CAP_SYS_RAWIO makes the probe provably unable
// to change drive state (the kernel refuses this call).
func HdparmStandby(device string) ([]byte, error) {
	if err := ValidateDevice(device); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeoutHdparm)
	defer cancel()
	return runHostCombined(ctx, "hdparm", hdparmStandbyCmd(ctx, device))
}

// Blkid runs the host's `blkid -o export`, raw-probing every block device to
// enumerate labels and filesystem types.
func Blkid() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeoutBlkid)
	defer cancel()
	return runHost(ctx, "blkid", blkidCmd(ctx))
}

// ZfsMount runs the host's `zfs mount -j`, returning the live mountpoint table
// as JSON. Must be the host's binary: the zfs userland has to match the loaded
// zfs.ko (see package doc).
func ZfsMount() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeoutZfsMount)
	defer cancel()
	return runHost(ctx, "zfs", zfsMountCmd(ctx))
}

// ZpoolStatus runs the host's `zpool status -LP -t <pool>`.
//
// -L resolves vdev symlinks and -P prints full paths, so members come back as
// real device nodes (/dev/sda1) instead of the partition UUIDs TrueNAS names
// them by. Without it a faulted member cannot be matched to a drive (#209). Output is combined
// because scan state can appear on stderr depending on the zfs build. Must be
// the host's binary: the zpool userland has to match the loaded zfs.ko (see
// package doc).
func ZpoolStatus(pool string) ([]byte, error) {
	if err := validPool(pool); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeoutZpool)
	defer cancel()
	return runHostCombined(ctx, "zpool", zpoolStatusCmd(ctx, pool))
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
	ctx, cancel := context.WithTimeout(context.Background(), timeoutJournalctl)
	defer cancel()
	return runHost(ctx, "journalctl", journalctlCmd(ctx, since, until))
}

// Version probes, used by internal/preflight at startup to check that the host
// provides each tool and at a version the probe can work with.
//
// All are read-only, touch no device, and return the tool's raw version banner
// for the caller to parse — parsing lives in preflight, where it is table-tested
// against captured output. Output is combined because these tools disagree about
// whether a version banner is stdout or stderr. A non-nil error carries the
// usual classification: ErrHostBinaryNotFound means the host lacks the tool,
// which for the graded-warn tools is a legitimate (non-fatal) answer.

// runVersion applies the shared version-probe time limit. A host tool that hangs on
// --version would otherwise stall startup before preflight can report anything.
func runVersion(name string, build func(context.Context) *exec.Cmd) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeoutVersion)
	defer cancel()
	return runHostCombined(ctx, name, build(ctx))
}

func ZfsVersion() ([]byte, error) { return runVersion("zfs", zfsVersionCmd) }

func ZpoolVersion() ([]byte, error) { return runVersion("zpool", zpoolVersionCmd) }

func BlkidVersion() ([]byte, error) { return runVersion("blkid", blkidVersionCmd) }

func HdparmVersion() ([]byte, error) { return runVersion("hdparm", hdparmVersionCmd) }

func JournalctlVersion() ([]byte, error) {
	return runVersion("journalctl", journalctlVersionCmd)
}
