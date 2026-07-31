package hostsim_test

import (
	"errors"
	"os/exec"
	"strings"
	"testing"

	"github.com/justo/spinwatch/probe/internal/hostcmd"
	"github.com/justo/spinwatch/probe/internal/preflight"
	"github.com/justo/spinwatch/probe/test/hostsim"
)

// These tests run the probe's real command builders through real os/exec against
// a fake host on PATH. Everything under internal/ stops at the exec boundary;
// this is the only place the two halves are proven to fit.

func deps(devices []string) preflight.Deps {
	return depsWithPaths(devices, func(string) bool { return true })
}

// depsWithPaths lets a test control which paths exist — the mounts always do,
// but a DEVICES entry may not, which is the whole point of the devices check.
func depsWithPaths(devices []string, exists func(string) bool) preflight.Deps {
	return preflight.HostDeps(
		devices,
		func() error { return nil }, // fanotify: supported
		func() ([]byte, error) { return []byte("CapEff:\t000001ffffffffff\n"), nil }, // privileged
		exists,
	)
}

func check(t *testing.T, r preflight.Report, name string) preflight.Check {
	t.Helper()
	for _, c := range r.Checks {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("no check %q in report", name)
	return preflight.Check{}
}

// The end-to-end happy path: real argv, real nsenter, real banners, real
// parsing. If any link in that chain is wrong this is the test that says so.
func TestPreflight_AgainstRealExec_HealthyHost(t *testing.T) {
	host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})

	report := preflight.Run(deps(nil))

	if !report.OK {
		t.Fatalf("healthy host should pass, failures: %v", report.Failures())
	}
	for _, c := range report.Checks {
		if c.Status != preflight.StatusOK {
			t.Errorf("check %q = %s (found %q): %s", c.Name, c.Status, c.Found, c.Detail)
		}
	}

	// Versions came back through real exec, not from a fixture.
	if got := check(t, report, "zfs").Found; got != "2.3.2" {
		t.Errorf("zfs version = %q, want 2.3.2", got)
	}
	if got := check(t, report, "blkid").Found; got != "2.41" {
		t.Errorf("blkid version = %q, want 2.41", got)
	}
	if got := check(t, report, "journalctl").Found; got != "257" {
		t.Errorf("journalctl version = %q, want 257", got)
	}
	if got := check(t, report, "smartctl").Found; got != "7.5" {
		t.Errorf("smartctl version = %q, want 7.5", got)
	}

	// And the argv that reached the host is the argv the contract test pins —
	// this is the half TestArgvContract cannot see, since it stops at *building*
	// the command. In particular blkid must arrive as `-V`, never bare: bare
	// blkid raw-probes every block device and must stay off the startup path.
	argv := host.Argv(t)
	want := map[string]bool{
		"zfs version": false, "zpool version": false, "blkid -V": false,
		"hdparm -V": false, "journalctl --version": false, "smartctl --version": false,
	}
	for _, line := range argv {
		if _, tracked := want[line]; tracked {
			want[line] = true
		}
	}
	for cmd, seen := range want {
		if !seen {
			t.Errorf("host never received %q; got %v", cmd, argv)
		}
	}
	for _, line := range argv {
		if line == "blkid" || strings.HasPrefix(line, "blkid -o") {
			t.Errorf("preflight ran a device-probing blkid (%q) on the startup path", line)
		}
	}
}

// The failure this whole feature exists for: a host that works, but is too old.
// Nothing errors — `zfs version` succeeds — so only the floor catches it.
func TestPreflight_AgainstRealExec_OldZFSFails(t *testing.T) {
	v := hostsim.Default()
	v.ZFS = "2.2.2"
	hostsim.Install(t, hostsim.Options{Versions: v})

	report := preflight.Run(deps(nil))

	if report.OK {
		t.Fatal("a host below the OpenZFS floor must not pass")
	}
	c := check(t, report, "zfs")
	if c.Status != preflight.StatusFail {
		t.Errorf("zfs = %s, want fail", c.Status)
	}
	if c.Found != "2.2.2" {
		t.Errorf("found = %q, want 2.2.2", c.Found)
	}
	if !strings.Contains(c.Detail, ">= "+preflight.MinZFS) {
		t.Errorf("detail should name the floor, got %q", c.Detail)
	}
}

// A missing host binary reaches us as a real nsenter 127, not exec.ErrNotFound —
// the whole reason classifyHostErr exists. Proven here against a real nsenter
// rather than a hand-built ExitError.
func TestPreflight_AgainstRealExec_MissingHostBinary(t *testing.T) {
	v := hostsim.Default()
	v.Journalctl = "" // host doesn't ship it
	hostsim.Install(t, hostsim.Options{Versions: v})

	report := preflight.Run(deps(nil))

	// journalctl is peripheral: attribution degrades, monitoring continues.
	if !report.OK {
		t.Errorf("a missing journalctl must not stop the probe, failures: %v", report.Failures())
	}
	c := check(t, report, "journalctl")
	if c.Status != preflight.StatusWarn {
		t.Errorf("journalctl = %s, want warn", c.Status)
	}
	if !strings.Contains(c.Detail, "does not provide") {
		t.Errorf("detail should blame the host, got %q", c.Detail)
	}

	// The sentinel survives the round trip, so callers can still match on it.
	_, err := hostcmd.JournalctlVersion()
	if !errors.Is(err, hostcmd.ErrHostBinaryNotFound) {
		t.Errorf("err = %v, want ErrHostBinaryNotFound", err)
	}
}

// No pid:host / CAP_SYS_ADMIN. Every host command fails at once, and the
// remediation must be the deploy profile — not "install zfs".
func TestPreflight_AgainstRealExec_NamespaceDenied(t *testing.T) {
	hostsim.Install(t, hostsim.Options{Versions: hostsim.Default(), NamespaceDenied: true})

	report := preflight.Run(deps(nil))

	if report.OK {
		t.Fatal("an unreachable host namespace must not pass")
	}
	for _, name := range []string{"zfs", "zpool", "blkid", "hdparm", "journalctl"} {
		c := check(t, report, name)
		if c.Status == preflight.StatusOK {
			t.Errorf("%s should not pass when the namespace is unreachable", name)
		}
		if !strings.Contains(c.Detail, "pid: host") {
			t.Errorf("%s detail should point at the deploy profile, got %q", name, c.Detail)
		}
		if strings.Contains(c.Detail, "Install it on the host") {
			t.Errorf("%s detail must not tell the operator to install anything: %q", name, c.Detail)
		}
	}

	// smartctl is bundled and runs directly, so it is unaffected — which is
	// exactly the diagnostic value of keeping it off nsenter.
	if c := check(t, report, "smartctl"); c.Status != preflight.StatusOK {
		t.Errorf("bundled smartctl = %s, want ok — it does not go through nsenter", c.Status)
	}

	_, err := hostcmd.ZfsVersion()
	if !errors.Is(err, hostcmd.ErrHostNamespace) {
		t.Errorf("err = %v, want ErrHostNamespace", err)
	}
}

// nsenter missing from our own image is a build regression, and must never be
// reported as a host problem — the operator can do nothing about it.
func TestPreflight_AgainstRealExec_NoNsenterIsNotAHostFault(t *testing.T) {
	hostsim.Install(t, hostsim.Options{Versions: hostsim.Default(), NoNsenter: true})

	_, err := hostcmd.ZfsVersion()
	if err == nil {
		t.Fatal("expected an error with no nsenter on PATH")
	}
	if errors.Is(err, hostcmd.ErrHostBinaryNotFound) || errors.Is(err, hostcmd.ErrHostNamespace) {
		t.Errorf("err = %v, must not be classified as a host fault", err)
	}
	if !strings.Contains(err.Error(), "nsenter") {
		t.Errorf("err = %v, should point at nsenter", err)
	}
}

// A target binary failing on its own terms is a real result, not a deployment
// fault. Verified against real nsenter output rather than a fixture, because
// this is precisely where a substring match on "nsenter: " would go wrong.
func TestHostcmd_AgainstRealExec_TargetFailurePassesThrough(t *testing.T) {
	hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})

	// Baseline: the known pool answers, so the plumbing works.
	if _, err := hostcmd.ZpoolStatus(hostsim.KnownPool); err != nil {
		t.Fatalf("zpool status on the known pool should succeed: %v", err)
	}

	// A pool the host does not have. zpool exits 1 on its own terms, through a
	// real nsenter — the case where a substring match on "nsenter: " anywhere
	// in the output would turn a real answer into a deployment fault.
	out, err := hostcmd.ZpoolStatus("definitelynotapool")
	if err == nil {
		t.Fatalf("expected zpool to fail for an unknown pool; output: %s", out)
	}
	if errors.Is(err, hostcmd.ErrHostBinaryNotFound) || errors.Is(err, hostcmd.ErrHostNamespace) {
		t.Errorf("a target-side failure was misclassified as a deployment fault: %v", err)
	}
	// It must surface as the target's own ExitError, unwrapped.
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		t.Errorf("err = %v, want the target's own *exec.ExitError", err)
	}
	// …and the target's message must survive for the caller to log.
	if !strings.Contains(string(out), "no such pool") {
		t.Errorf("output %q lost the target's own diagnostic", out)
	}
}

// DEVICES entries that name nothing are invisible today — a Debug log and a
// drive that never appears. Verified end to end through the real check.
func TestPreflight_AgainstRealExec_BadDevicesWarn(t *testing.T) {
	hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})

	// The mounts exist; the allowlisted drive does not.
	exists := func(p string) bool { return p == "/dev" || p == "/mnt" }
	report := preflight.Run(depsWithPaths([]string{"/dev/disk/by-id/ata-NOPE", "--flag"}, exists))

	c := check(t, report, "devices")
	if c.Status != preflight.StatusWarn {
		t.Errorf("devices = %s, want warn", c.Status)
	}
	if !strings.Contains(c.Detail, "ata-NOPE") {
		t.Errorf("detail should name the missing entry: %q", c.Detail)
	}
	if !strings.Contains(c.Detail, "--flag") {
		t.Errorf("detail should name the malformed entry: %q", c.Detail)
	}
	if !report.OK {
		t.Error("bad DEVICES entries must not stop the probe booting")
	}
}
