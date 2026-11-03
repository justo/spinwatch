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
	ZFS          string // the OpenZFS release `zpool version` reports
	Hdparm       string
	Journalctl   string
	OpenSeaChest string
	Smbstatus    string
	Smartctl     string // bundled, so not behind nsenter
}

// Default is a healthy, current host with every tool present.
func Default() Versions {
	return Versions{
		ZFS:          "2.3.2",
		Hdparm:       "9.65",
		Journalctl:   "257",
		OpenSeaChest: "4.10.0",
		Smbstatus:    "4.22.10-truenas",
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

	// EPCCapture names the testdata/epc file openSeaChest replays for
	// --showEPCSettings ("" is no-standby-y.txt), exiting EPCExit after it:
	// unsupported.txt was captured with exit 4.
	EPCCapture string
	EPCExit    int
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

// InstallSysfsCaptures builds a fake /sys/block from the captured entries in
// testdata/sysfs, each under the kernel name given (sda → "scsi-virtio").
func InstallSysfsCaptures(t *testing.T, kinds map[string]string) {
	t.Helper()
	root := t.TempDir()
	for name, kind := range kinds {
		src := filepath.Join("testdata", "sysfs", kind)
		if err := os.CopyFS(filepath.Join(root, name), os.DirFS(src)); err != nil {
			t.Fatalf("copying sysfs capture %s for %s: %v", kind, name, err)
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
		writeScript(t, filepath.Join(binDir, "nsenter"), nsenterScript(t, hostDir, opts.NamespaceDenied))
	}

	// An empty version means the host lacks the tool, so the stub simply isn't
	// written and the fake nsenter 127s on it.
	if versions.ZFS != "" {
		writeScript(t, filepath.Join(hostDir, "zpool"), zpoolScript(host.ArgvLog, versions.ZFS))
		writeScript(t, filepath.Join(hostDir, "zfs"), zfsScript(t, host.ArgvLog))
	}
	if versions.Hdparm != "" {
		writeScript(t, filepath.Join(hostDir, "hdparm"), hdparmScript(host.ArgvLog, versions.Hdparm))
	}
	if versions.Journalctl != "" {
		writeScript(t, filepath.Join(hostDir, "journalctl"), journalctlScript(host.ArgvLog, versions.Journalctl))
	}
	if versions.OpenSeaChest != "" {
		writeScript(t, filepath.Join(hostDir, "openSeaChest_PowerControl"),
			openSeaChestScript(t, host.ArgvLog, versions.OpenSeaChest, opts.EPCCapture, opts.EPCExit))
	}

	if versions.Smbstatus != "" {
		writeScript(t, filepath.Join(hostDir, "smbstatus"), smbstatusScript(t, host.ArgvLog, versions.Smbstatus))
	}

	// smartctl is bundled in the real image, so it goes straight on PATH rather
	// than behind nsenter — the same asymmetry the production code relies on.
	if versions.Smartctl != "" {
		writeScript(t, filepath.Join(binDir, "smartctl"), smartctlScript(host.ArgvLog, versions.Smartctl))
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

// Both diagnostics come from testdata/nsenter (#282) rather than being quoted
// here, which only proved the stub and the classifier agreed. The capture's
// `nosuchbinary` is swapped for `$cmd`, the one variable in it.
func nsenterScript(t *testing.T, hostDir string, namespaceDenied bool) string {
	t.Helper()
	deny := ""
	if namespaceDenied {
		deny = fmt.Sprintf(`echo %q >&2
exit 1
`, nsenterFixture(t, "no-namespace.txt"))
	}
	notFound := strings.Replace(nsenterFixture(t, "missing-binary.txt"), "nosuchbinary", `$cmd`, 1)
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
  echo "%s" >&2
  exit 127
fi
exec "$target" "$@"
`, deny, hostDir, notFound)
}

func nsenterFixture(t *testing.T, name string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("testdata", "nsenter", name))
	if err != nil {
		t.Fatalf("nsenter fixture %s: %v", name, err)
	}
	return strings.TrimSpace(string(body))
}

// KnownPool is the only pool the stub host recognises. `zpool status` on
// anything else fails the way the real zpool does — which is a legitimate
// result, not a deployment fault, and must not be reclassified as one.
const KnownPool = "tank"

// zpoolScript stubs zpool: `version` prints the two-line banner, `status`
// answers only for KnownPool, and anything else exits non-zero on the target's
// own terms.
//
// The status output carries a full config block so the integration path
// exercises the real vdev parser (#209) rather than just the `state:` line.
func zpoolScript(argvLog, version string) string {
	return fmt.Sprintf(`#!/bin/sh
echo "$(basename "$0") $*" >> %q
case "$1" in
  version)
    echo "zfs-%s-1"
    echo "zfs-kmod-%s-1"
    ;;
  status)
    # `+"`zpool status -LP -t <pool>`"+` — the pool is the last argument, read
    # positionally so adding a flag does not silently break the stub.
    for pool_arg; do :; done
    if [ "$pool_arg" != "%s" ]; then
      echo "cannot open '$pool_arg': no such pool" >&2
      exit 1
    fi
    echo "  pool: $pool_arg"
    echo " state: ONLINE"
    echo "  scan: scrub repaired 0B in 00:12:04 with 0 errors on Sun Aug 10 04:11:05 2026"
    echo "config:"
    echo ""
    echo "	NAME           STATE     READ WRITE CKSUM"
    echo "	$pool_arg      ONLINE       0     0     0"
    echo "	  mirror-0     ONLINE       0     0     0"
    echo "	    /dev/sda1  ONLINE       0     0     0"
    echo "	    /dev/sdb1  ONLINE       0     0     0"
    echo ""
    echo "errors: No known data errors"
    ;;
  *)
    echo "cannot open '$*': no such pool" >&2
    exit 1
    ;;
esac
`, argvLog, version, version, KnownPool)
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

func journalctlScript(argvLog, version string) string {
	return fmt.Sprintf(`#!/bin/sh
echo "journalctl $*" >> %q
case "$1" in
  --version)
    echo "systemd %s (%s.2-1)"
    echo "+PAM +AUDIT +SELINUX"
    ;;
  *) ;;  # empty journal window
esac
`, argvLog, version, version)
}

// The fake replays a real openSeaChest capture (testdata/epc, #270) rather than
// echoing a shape we invented. The invented one matched the parser and nothing
// else, so this test could only ever prove the parser agreed with its author.
func openSeaChestScript(t *testing.T, argvLog, version, capture string, exit int) string {
	t.Helper()
	if capture == "" {
		capture = "no-standby-y.txt"
	}
	fixture, err := filepath.Abs(filepath.Join("testdata", "epc", capture))
	if err != nil {
		t.Fatalf("resolving EPC fixture: %v", err)
	}
	if _, err := os.Stat(fixture); err != nil {
		t.Fatalf("EPC fixture missing: %v", err)
	}
	return fmt.Sprintf(`#!/bin/sh
echo "openSeaChest_PowerControl $*" >> %q
case "$1" in
  --version) echo "openSeaChest_PowerControl Version: %s" ;;
  *) cat %q; exit %d ;;
esac
`, argvLog, version, fixture, exit)
}

// Replays the 25.10 rig capture of `zfs get … atime,relatime` (testdata/zfs, #77).
func zfsScript(t *testing.T, argvLog string) string {
	t.Helper()
	fixture, err := filepath.Abs(filepath.Join("testdata", "zfs", "get-atime-25.10.7.txt"))
	if err != nil {
		t.Fatalf("resolving zfs fixture: %v", err)
	}
	if _, err := os.Stat(fixture); err != nil {
		t.Fatalf("zfs fixture missing: %v", err)
	}
	return fmt.Sprintf(`#!/bin/sh
echo "zfs $*" >> %q
case "$1" in
  get) cat %q ;;
  *) echo "unsupported zfs command" >&2; exit 2 ;;
esac
`, argvLog, fixture)
}

// Replays the 25.10 rig capture (testdata/smbstatus, #239): two sessions.
func smbstatusScript(t *testing.T, argvLog, version string) string {
	t.Helper()
	fixture, err := filepath.Abs(filepath.Join("testdata", "smbstatus", "j-two-sessions-25.10.json"))
	if err != nil {
		t.Fatalf("resolving smbstatus fixture: %v", err)
	}
	if _, err := os.Stat(fixture); err != nil {
		t.Fatalf("smbstatus fixture missing: %v", err)
	}
	return fmt.Sprintf(`#!/bin/sh
echo "smbstatus $*" >> %q
case "$1" in
  --version) echo "Version %s" ;;
  *) cat %q ;;
esac
`, argvLog, version, fixture)
}

func smartctlScript(argvLog, version string) string {
	return fmt.Sprintf(`#!/bin/sh
echo "smartctl $*" >> %q
case "$1" in
  --version)
    echo "smartctl %s 2025-04-30 r5714 [x86_64-linux-6.12.0] (local build)"
    ;;
  *)
    echo '{"power_mode":{"name":"ACTIVE"},"model_name":"FAKE-MODEL","serial_number":"SN-FAKE"}'
    ;;
esac
`, argvLog, version)
}

func writeScript(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatalf("writing %s: %v", path, err)
	}
}
