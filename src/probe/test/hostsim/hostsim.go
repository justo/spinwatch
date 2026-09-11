// Package hostsim builds a fake host environment on PATH so the probe's exec
// boundary can be tested for real, without a NAS.
//
// Every other test in the tree stops at the edge of os/exec: argv builders
// pinned by TestArgvContract, version parsers table-tested against captured
// banners, the nsenter classifier fed hand-built ExitErrors. None of that
// proves the pieces fit — that the argv actually reaches the host binary, that
// its banner returns through the plumbing we chose, or that a real nsenter
// failure classifies the way the fixtures claim.
//
// The fake `nsenter` written early on PATH speaks the real protocol, and the
// probe is neither modified nor aware of any of it: it runs its real command
// builders through real os/exec.
package hostsim

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Versions the stub host reports. Zero values mean "the host does not provide
// this binary", which the fake nsenter reports exactly as the real one does.
type Versions struct {
	ZFS          string // reported by both `zfs version` and `zpool version`
	Blkid        string
	Hdparm       string
	Journalctl   string
	OpenSeaChest string
	Smartctl     string // bundled, so not behind nsenter
}

// Default is a healthy, current host: everything present and above the floors.
func Default() Versions {
	return Versions{
		ZFS:          "2.3.2",
		Blkid:        "2.41",
		Hdparm:       "9.65",
		Journalctl:   "257",
		OpenSeaChest: "4.10.0",
		Smartctl:     "7.5",
	}
}

// Host is a fake host environment installed on PATH.
type Host struct {
	root string
	// ArgvLog is the file each stub appends its full argv to, so a test can
	// assert what actually reached the host side of nsenter.
	ArgvLog string
}

// Options controls how the fake host misbehaves.
type Options struct {
	Versions Versions

	// NamespaceDenied makes nsenter fail the way it does without pid:host or
	// CAP_SYS_ADMIN — before the target binary is ever reached.
	NamespaceDenied bool

	// NoNsenter removes nsenter itself. In production this can only mean the
	// probe image build regressed, and must not be reported as a host fault.
	//
	// This also isolates PATH to the fake bin dir. It has to: most Linux boxes
	// (including CI runners and this repo's dev container) ship a real nsenter
	// in /usr/bin, so merely omitting the stub would find that one instead and
	// the test would silently exercise the opposite scenario.
	NoNsenter bool
}

// InstallSysBlock writes a fake /sys/block tree mapping kernel device names to
// SCSI generic handles (sda → sg0) and points the probe at it for the test.
// openSeaChest opens /dev/sg<N> rather than the block device, so this is what
// makes an EPC read reachable off real hardware.
func InstallSysBlock(t *testing.T, handles map[string]string) {
	t.Helper()
	root := t.TempDir()
	for device, sg := range handles {
		if err := os.MkdirAll(filepath.Join(root, device, "device", "scsi_generic", sg), 0o755); err != nil {
			t.Fatalf("mkdir fake sysfs for %s: %v", device, err)
		}
	}
	t.Setenv("SPINWATCH_SYS_BLOCK", root)
}

// Install writes the fake host into a temp dir and prepends it to PATH for the
// duration of the test. PATH is restored by t.Setenv.
func Install(t *testing.T, opts Options) *Host {
	t.Helper()

	root := t.TempDir()
	binDir := filepath.Join(root, "bin")   // on PATH: nsenter + bundled smartctl
	hostDir := filepath.Join(root, "host") // "inside" the host mount namespace
	for _, dir := range []string{binDir, hostDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	host := &Host{root: root, ArgvLog: filepath.Join(root, "argv.log")}
	versions := opts.Versions

	if !opts.NoNsenter {
		writeScript(t, filepath.Join(binDir, "nsenter"), nsenterScript(hostDir, opts.NamespaceDenied))
	}

	// An empty version means the host lacks the tool, so the stub simply isn't
	// written and the fake nsenter 127s on it.
	if versions.ZFS != "" {
		writeScript(t, filepath.Join(hostDir, "zfs"), zfsScript(t, host.ArgvLog, versions.ZFS))
		writeScript(t, filepath.Join(hostDir, "zpool"), zfsScript(t, host.ArgvLog, versions.ZFS))
	}
	if versions.Blkid != "" {
		writeScript(t, filepath.Join(hostDir, "blkid"), blkidScript(t, host.ArgvLog, versions.Blkid))
	}
	if versions.Hdparm != "" {
		writeScript(t, filepath.Join(hostDir, "hdparm"), hdparmScript(host.ArgvLog, versions.Hdparm))
	}
	if versions.Journalctl != "" {
		writeScript(t, filepath.Join(hostDir, "journalctl"), journalctlScript(t, host.ArgvLog, versions.Journalctl))
	}
	if versions.OpenSeaChest != "" {
		writeScript(t, filepath.Join(hostDir, "openSeaChest_PowerControl"),
			openSeaChestScript(t, host.ArgvLog, versions.OpenSeaChest))
	}

	// smartctl is bundled in the real image, so it goes straight on PATH rather
	// than behind nsenter — the same asymmetry the production code relies on.
	if versions.Smartctl != "" {
		writeScript(t, filepath.Join(binDir, "smartctl"), smartctlScript(t, host.ArgvLog, versions.Smartctl))
	}

	if opts.NoNsenter {
		t.Setenv("PATH", binDir)
	} else {
		t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	return host
}

// Argv returns every command line the fake host received, in order, each the
// full space-separated argv as the stub saw it.
func (h *Host) Argv(t *testing.T) []string {
	t.Helper()
	data, err := os.ReadFile(h.ArgvLog)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatalf("reading argv log: %v", err)
	}
	var lines []string
	for _, line := range strings.Split(string(data), "\n") {
		if line != "" {
			lines = append(lines, line)
		}
	}
	return lines
}

// nsenterScript reproduces the parts of nsenter's behaviour the probe depends
// on, including its diagnostics — those exact strings are what classifyHostErr
// keys on, so hard-coding them here is the point rather than a shortcut.
func nsenterScript(hostDir string, namespaceDenied bool) string {
	deny := ""
	if namespaceDenied {
		deny = `echo "nsenter: cannot open /proc/1/ns/mnt: Permission denied" >&2
exit 1
`
	}
	return fmt.Sprintf(`#!/bin/sh
%s
# Real invocation shape: nsenter --target 1 --mount -- <cmd> [args...]
[ "$1" = "--target" ] || { echo "nsenter: unexpected argv: $*" >&2; exit 1; }
[ "$2" = "1" ]        || { echo "nsenter: unexpected target: $2" >&2; exit 1; }
[ "$3" = "--mount" ]  || { echo "nsenter: unexpected namespace: $3" >&2; exit 1; }
[ "$4" = "--" ]       || { echo "nsenter: missing argv separator: $4" >&2; exit 1; }
shift 4

cmd="$1"; shift
target="%s/$cmd"
if [ ! -x "$target" ]; then
  # Byte-for-byte what util-linux emits when it cannot exec the target.
  echo "nsenter: failed to execute $cmd: No such file or directory" >&2
  exit 127
fi
exec "$target" "$@"
`, deny, hostDir)
}

// KnownPool is the only pool the stub host recognises. `zpool status` on
// anything else fails the way the real zpool does — which is a legitimate
// result, not a deployment fault, and must not be reclassified as one.
const KnownPool = "tank"

// zfsScript stubs both zfs and zpool: `version` prints the two-line banner,
// `mount -j` and `status` replay fixtures, and anything else exits non-zero on
// the target's own terms. The status fixture carries a full config block so the
// integration path exercises the real vdev parser (#209), not just `state:`.
func zfsScript(t *testing.T, argvLog, version string) string {
	t.Helper()
	return fmt.Sprintf(`#!/bin/sh
echo "$(basename "$0") $*" >> %q
case "$1" in
  version)
    echo "zfs-%s-1"
    echo "zfs-kmod-%s-1"
    ;;
  mount)
    cat %q
    ;;
  status)
    # `+"`zpool status -LP -t <pool>`"+` — the pool is the last argument, read
    # positionally so adding a flag does not silently break the stub.
    for pool_arg; do :; done
    if [ "$pool_arg" != "%s" ]; then
      echo "cannot open '$pool_arg': no such pool" >&2
      exit 1
    fi
    cat %q
    ;;
  *)
    echo "cannot open '$*': no such pool" >&2
    exit 1
    ;;
esac
`, argvLog, version, version,
		fixturePath(t, "zfs-mount", "mounts.json"),
		KnownPool,
		fixturePath(t, "zpool-status", "healthy-mirror.txt"))
}

func blkidScript(t *testing.T, argvLog, version string) string {
	t.Helper()
	return fmt.Sprintf(`#!/bin/sh
echo "blkid $*" >> %q
case "$1" in
  -V) echo "blkid from util-linux %s (libblkid %s.0, 01-Jan-2026)" ;;
  *)  cat %q ;;
esac
`, argvLog, version, version, fixturePath(t, "blkid", "export.txt"))
}

func hdparmScript(argvLog, version string) string {
	return fmt.Sprintf(`#!/bin/sh
echo "hdparm $*" >> %q
case "$1" in
  -V) echo "hdparm v%s" ;;
  -y) echo "issuing standby command" ;;
esac
`, argvLog, version)
}

func journalctlScript(t *testing.T, argvLog, version string) string {
	t.Helper()
	return fmt.Sprintf(`#!/bin/sh
echo "journalctl $*" >> %q
case "$1" in
  --version)
    echo "systemd %s (%s.2-1)"
    echo "+PAM +AUDIT +SELINUX"
    ;;
  *) cat %q ;;
esac
`, argvLog, version, version, fixturePath(t, "journalctl", "wake-window.jsonl"))
}

// Every stub replays a fixture from testdata rather than echoing a shape
// written here. The invented shapes matched their parsers and nothing else, so
// these tests could only ever prove a parser agreed with its author (#270,
// #272). Only testdata/epc is a real capture; the rest are reconstructed and
// carry UNVALIDATED markers on the code they exercise — but the fiction now
// lives in one file per tool, which a capture replaces in one step.
func fixturePath(t *testing.T, dir, name string) string {
	t.Helper()
	path, err := filepath.Abs(filepath.Join("testdata", dir, name))
	if err != nil {
		t.Fatalf("resolving fixture %s/%s: %v", dir, name, err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("fixture missing: %v", err)
	}
	return path
}

func openSeaChestScript(t *testing.T, argvLog, version string) string {
	t.Helper()
	return fmt.Sprintf(`#!/bin/sh
echo "openSeaChest_PowerControl $*" >> %q
case "$1" in
  --version) echo "openSeaChest_PowerControl Version: %s" ;;
  *) cat %q ;;
esac
`, argvLog, version, fixturePath(t, "epc", "no-standby-y.txt"))
}

func smartctlScript(t *testing.T, argvLog, version string) string {
	t.Helper()
	return fmt.Sprintf(`#!/bin/sh
echo "smartctl $*" >> %q
case "$1" in
  --version)
    echo "smartctl %s 2025-04-30 r5714 [x86_64-linux-6.12.0] (local build)"
    ;;
  *) cat %q ;;
esac
`, argvLog, version, fixturePath(t, "smartctl", "spinning.json"))
}

func writeScript(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatalf("writing %s: %v", path, err)
	}
}
