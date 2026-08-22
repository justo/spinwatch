// Package hostsim builds a fake host environment on PATH so the probe's exec
// boundary can be tested for real.
//
// Why this exists: every other test in the tree stops at the edge of os/exec.
// The argv builders are pinned by TestArgvContract, the version parsers are
// table-tested against captured banners, and the nsenter failure classifier is
// fed hand-built ExitErrors. None of that proves the pieces fit together — that
// the argv we build actually reaches the host binary, that its banner comes back
// through the stdout/stderr plumbing we chose, or that a real nsenter failure
// classifies the way the hand-built fixtures say it should.
//
// hostsim closes that gap without a NAS. It writes a fake `nsenter` early on
// PATH that speaks the real protocol — it parses `--target 1 --mount -- <cmd>`,
// dispatches to a stub, and emits nsenter's genuine diagnostics and exit codes
// when it can't. The probe is not modified or aware of any of this: it runs its
// real command builders through real os/exec.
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
	ZFS        string // reported by both `zfs version` and `zpool version`
	Blkid      string
	Hdparm     string
	Journalctl string
	Smartctl   string // bundled, so not behind nsenter
}

// Default is a healthy, current host: everything present and above the floors.
func Default() Versions {
	return Versions{
		ZFS:        "2.3.2",
		Blkid:      "2.41",
		Hdparm:     "9.65",
		Journalctl: "257",
		Smartctl:   "7.5",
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

// Install writes the fake host into a temp dir and prepends it to PATH for the
// duration of the test. PATH is restored by t.Setenv.
func Install(t *testing.T, opts Options) *Host {
	t.Helper()

	root := t.TempDir()
	binDir := filepath.Join(root, "bin")   // on PATH: nsenter + bundled smartctl
	hostDir := filepath.Join(root, "host") // "inside" the host mount namespace
	for _, d := range []string{binDir, hostDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	h := &Host{root: root, ArgvLog: filepath.Join(root, "argv.log")}
	v := opts.Versions

	if !opts.NoNsenter {
		writeScript(t, filepath.Join(binDir, "nsenter"), nsenterScript(hostDir, opts.NamespaceDenied))
	}

	// Host-provided binaries. An empty version means the host lacks the tool,
	// so the stub simply isn't written and the fake nsenter 127s on it.
	if v.ZFS != "" {
		writeScript(t, filepath.Join(hostDir, "zfs"), zfsScript(h.ArgvLog, v.ZFS))
		writeScript(t, filepath.Join(hostDir, "zpool"), zfsScript(h.ArgvLog, v.ZFS))
	}
	if v.Blkid != "" {
		writeScript(t, filepath.Join(hostDir, "blkid"), blkidScript(h.ArgvLog, v.Blkid))
	}
	if v.Hdparm != "" {
		writeScript(t, filepath.Join(hostDir, "hdparm"), hdparmScript(h.ArgvLog, v.Hdparm))
	}
	if v.Journalctl != "" {
		writeScript(t, filepath.Join(hostDir, "journalctl"), journalctlScript(h.ArgvLog, v.Journalctl))
	}

	// smartctl is bundled in the real image, so it goes straight on PATH rather
	// than behind nsenter — the same asymmetry the production code relies on.
	if v.Smartctl != "" {
		writeScript(t, filepath.Join(binDir, "smartctl"), smartctlScript(h.ArgvLog, v.Smartctl))
	}

	if opts.NoNsenter {
		t.Setenv("PATH", binDir)
	} else {
		t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	return h
}

// Argv returns every command line the fake host actually received, in order.
// Each entry is the full argv as the stub saw it, space-separated.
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
// `mount -j` prints an empty dataset table, `status` answers only for
// KnownPool, and anything else exits non-zero on the target's own terms.
//
// The status output carries a full config block so the integration path
// exercises the real vdev parser (#209) rather than just the `state:` line.
func zfsScript(argvLog, version string) string {
	return fmt.Sprintf(`#!/bin/sh
echo "$(basename "$0") $*" >> %q
case "$1" in
  version)
    echo "zfs-%s-1"
    echo "zfs-kmod-%s-1"
    ;;
  mount)
    echo '{"output_version":{"command":"zfs mount","vers_major":0,"vers_minor":1},"datasets":{}}'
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

func blkidScript(argvLog, version string) string {
	return fmt.Sprintf(`#!/bin/sh
echo "blkid $*" >> %q
case "$1" in
  -V) echo "blkid from util-linux %s (libblkid %s.0, 01-Jan-2026)" ;;
  *)  ;;  # -o export with nothing to report: empty output, exit 0
esac
`, argvLog, version, version)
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
