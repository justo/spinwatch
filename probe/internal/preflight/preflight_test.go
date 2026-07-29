package preflight

import (
	"errors"
	"fmt"
	"strings"
	"syscall"
	"testing"

	"github.com/justo/spinwatch/probe/internal/hostcmd"
)

// banner returns a getter yielding fixed output, and never an error.
func banner(s string) func() ([]byte, error) {
	return func() ([]byte, error) { return []byte(s), nil }
}

// failing returns a getter that always fails with err.
func failing(err error) func() ([]byte, error) {
	return func() ([]byte, error) { return nil, err }
}

// healthyDeps is a host where everything is present and current. Tests break
// one thing at a time from here, so each case's diff is the thing under test.
func healthyDeps() Deps {
	return Deps{
		ZfsVersion:        banner("zfs-2.3.2-1\nzfs-kmod-2.3.2-1\n"),
		ZpoolVersion:      banner("zfs-2.3.2-1\nzfs-kmod-2.3.2-1\n"),
		BlkidVersion:      banner("blkid from util-linux 2.41 (libblkid 2.41.0, 01-Jan-2026)\n"),
		HdparmVersion:     banner("hdparm v9.65\n"),
		JournalctlVersion: banner("systemd 257 (257.2-1)\n"),
		SmartctlVersion:   banner("smartctl 7.5 2025-04-30 r5714 [x86_64-linux-6.12.0] (local build)\n"),
		FanotifySupported: func() error { return nil },
		ProcStatus:        func() ([]byte, error) { return []byte("CapEff:\t000001ffffffffff\n"), nil },
		PathExists:        func(string) bool { return true },
	}
}

func checkByName(t *testing.T, r Report, name string) Check {
	t.Helper()
	for _, c := range r.Checks {
		if c.Name == name {
			return c
		}
	}
	t.Fatalf("no check named %q in report (%d checks)", name, len(r.Checks))
	return Check{}
}

func TestRun_HealthyHostPassesEverything(t *testing.T) {
	r := Run(healthyDeps())
	if !r.OK {
		t.Errorf("healthy host should pass, failures: %v", r.Failures())
	}
	for _, c := range r.Checks {
		if c.Status != StatusOK {
			t.Errorf("check %q = %s (%s), want ok", c.Name, c.Status, c.Detail)
		}
	}
}

// The grading table from the issue, asserted directly: which dependencies are
// allowed to keep the probe from booting, and which only degrade a feature.
func TestRun_Grading(t *testing.T) {
	cases := []struct {
		name    string
		break_  func(*Deps)
		check   string
		want    string
		wantOK  bool
		wantMsg string
	}{
		{
			name:   "missing zfs is fatal",
			break_: func(d *Deps) { d.ZfsVersion = failing(hostcmd.ErrHostBinaryNotFound) },
			check:  "zfs", want: StatusFail, wantOK: false,
			wantMsg: "the host does not provide zfs",
		},
		{
			name:   "missing zpool is fatal",
			break_: func(d *Deps) { d.ZpoolVersion = failing(hostcmd.ErrHostBinaryNotFound) },
			check:  "zpool", want: StatusFail, wantOK: false,
		},
		{
			name:   "missing blkid is fatal",
			break_: func(d *Deps) { d.BlkidVersion = failing(hostcmd.ErrHostBinaryNotFound) },
			check:  "blkid", want: StatusFail, wantOK: false,
		},
		{
			// The reason this issue exists: an old-but-working zfs returns no
			// error at all, so only a version floor catches it.
			name:   "zfs below the floor is fatal",
			break_: func(d *Deps) { d.ZfsVersion = banner("zfs-2.2.2-1\nzfs-kmod-2.2.2-1\n") },
			check:  "zfs", want: StatusFail, wantOK: false,
			wantMsg: "needs >= 2.3.0",
		},
		{
			name:   "missing journalctl only warns",
			break_: func(d *Deps) { d.JournalctlVersion = failing(hostcmd.ErrHostBinaryNotFound) },
			check:  "journalctl", want: StatusWarn, wantOK: true,
		},
		{
			name:   "missing hdparm only warns",
			break_: func(d *Deps) { d.HdparmVersion = failing(hostcmd.ErrHostBinaryNotFound) },
			check:  "hdparm", want: StatusWarn, wantOK: true,
		},
		{
			name:   "old smartctl only warns",
			break_: func(d *Deps) { d.SmartctlVersion = banner("smartctl 7.4 2023-08-01 r5530\n") },
			check:  "smartctl", want: StatusWarn, wantOK: true,
			wantMsg: "coarse STANDBY/ACTIVE",
		},
		{
			// Bundled, so a failure is our image's fault — and must say so
			// rather than sending the operator to their NAS.
			name:   "broken bundled smartctl warns and blames the image",
			break_: func(d *Deps) { d.SmartctlVersion = failing(errors.New("no such file")) },
			check:  "smartctl", want: StatusWarn, wantOK: true,
			wantMsg: "probe image",
		},
		{
			// An unparseable banner must not be read as "old". Refusing to boot
			// because a vendor reworded a version string is the worse failure.
			name:   "unreadable zfs banner warns rather than failing",
			break_: func(d *Deps) { d.ZfsVersion = banner("ZFS: the next generation\n") },
			check:  "zfs", want: StatusWarn, wantOK: true,
			wantMsg: "could not be read",
		},
		{
			name:   "missing /dev is fatal",
			break_: func(d *Deps) { d.PathExists = func(p string) bool { return p != "/dev" } },
			check:  "mount /dev", want: StatusFail, wantOK: false,
		},
		{
			name:   "missing /mnt is fatal",
			break_: func(d *Deps) { d.PathExists = func(p string) bool { return p != "/mnt" } },
			check:  "mount /mnt", want: StatusFail, wantOK: false,
		},
		{
			name: "missing CAP_SYS_ADMIN is fatal",
			break_: func(d *Deps) {
				d.ProcStatus = func() ([]byte, error) { return []byte("CapEff:\t00000000a80425fb\n"), nil }
			},
			check: "capabilities", want: StatusFail, wantOK: false,
			wantMsg: "SYS_ADMIN",
		},
		{
			// Monitoring is unaffected; only the force-sleep path dies.
			name: "missing CAP_SYS_RAWIO only warns",
			break_: func(d *Deps) {
				d.ProcStatus = func() ([]byte, error) { return []byte("CapEff:\t00000000a82425fb\n"), nil }
			},
			check: "capabilities", want: StatusWarn, wantOK: true,
			wantMsg: "SYS_RAWIO",
		},
		{
			name:   "fanotify denied is fatal",
			break_: func(d *Deps) { d.FanotifySupported = func() error { return syscall.EPERM } },
			check:  "fanotify", want: StatusFail, wantOK: false,
			wantMsg: "CAP_SYS_ADMIN",
		},
		{
			name:   "fanotify unsupported is fatal",
			break_: func(d *Deps) { d.FanotifySupported = func() error { return syscall.ENOSYS } },
			check:  "fanotify", want: StatusFail, wantOK: false,
			wantMsg: "does not implement fanotify",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			d := healthyDeps()
			tc.break_(&d)
			r := Run(d)

			if r.OK != tc.wantOK {
				t.Errorf("Report.OK = %v, want %v (failures: %v)", r.OK, tc.wantOK, r.Failures())
			}
			c := checkByName(t, r, tc.check)
			if c.Status != tc.want {
				t.Errorf("check %q = %s, want %s (detail: %s)", tc.check, c.Status, tc.want, c.Detail)
			}
			if tc.wantMsg != "" && !strings.Contains(c.Detail, tc.wantMsg) {
				t.Errorf("detail %q lacks %q", c.Detail, tc.wantMsg)
			}
		})
	}
}

// not-found and denied are different diagnoses with different fixes, and the
// message must not blur them — installing zfs does not fix a missing pid:host,
// and the namespace fault is global rather than about the one binary named.
func TestRun_NotFoundVsDenied(t *testing.T) {
	notFound := healthyDeps()
	notFound.ZfsVersion = failing(fmt.Errorf("%w: the host must provide %q", hostcmd.ErrHostBinaryNotFound, "zfs"))
	nf := checkByName(t, Run(notFound), "zfs")

	denied := healthyDeps()
	denied.ZfsVersion = failing(fmt.Errorf("%w: permission denied", hostcmd.ErrHostNamespace))
	dn := checkByName(t, Run(denied), "zfs")

	if !strings.Contains(nf.Detail, "does not provide") {
		t.Errorf("not-found detail should say the host lacks the tool, got %q", nf.Detail)
	}
	if strings.Contains(nf.Detail, "pid: host") {
		t.Errorf("not-found detail must not blame the deploy profile, got %q", nf.Detail)
	}
	if !strings.Contains(dn.Detail, "pid: host") {
		t.Errorf("denied detail should point at the deploy profile, got %q", dn.Detail)
	}
	if !strings.Contains(dn.Detail, "not just this one") {
		t.Errorf("denied detail should say the fault is global, got %q", dn.Detail)
	}
}

func TestRun_DevicesCheck(t *testing.T) {
	// No allowlist: nothing to check, so no check is emitted at all.
	if r := Run(healthyDeps()); func() bool {
		for _, c := range r.Checks {
			if c.Name == "devices" {
				return true
			}
		}
		return false
	}() {
		t.Error("no DEVICES set should emit no devices check")
	}

	// A typo'd entry: today this is a Debug log and an invisibly absent drive.
	d := healthyDeps()
	d.Devices = []string{"/dev/disk/by-id/ata-GOOD", "/dev/disk/by-id/ata-TYPO"}
	d.PathExists = func(p string) bool { return p != "/dev/disk/by-id/ata-TYPO" }

	r := Run(d)
	c := checkByName(t, r, "devices")
	if c.Status != StatusWarn {
		t.Errorf("devices = %s, want warn", c.Status)
	}
	if !strings.Contains(c.Detail, "ata-TYPO") {
		t.Errorf("detail should name the missing entry, got %q", c.Detail)
	}
	if strings.Contains(c.Detail, "ata-GOOD") {
		t.Errorf("detail should not name entries that exist, got %q", c.Detail)
	}
	if !r.OK {
		t.Error("a bad DEVICES entry must not stop the probe booting")
	}
}

// A Deps with nothing wired must not panic — it is the shape a future caller
// gets wrong most easily.
func TestRun_ZeroDepsDoesNotPanic(t *testing.T) {
	r := Run(Deps{})
	if r.OK {
		t.Error("a report with no probes wired should not be OK")
	}
	if len(r.Checks) == 0 {
		t.Error("expected checks even with no deps")
	}
}

func TestReport_Failures(t *testing.T) {
	d := healthyDeps()
	d.ZfsVersion = failing(hostcmd.ErrHostBinaryNotFound)
	d.PathExists = func(p string) bool { return p != "/mnt" }

	got := Run(d).Failures()
	want := map[string]bool{"zfs": true, "mount /mnt": true}
	if len(got) != len(want) {
		t.Fatalf("Failures() = %v, want exactly %v", got, want)
	}
	for _, name := range got {
		if !want[name] {
			t.Errorf("unexpected failure %q", name)
		}
	}
}
