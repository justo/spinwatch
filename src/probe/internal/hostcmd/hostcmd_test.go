package hostcmd

import (
	"context"
	"errors"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"
)

// fakeFailure produces a genuine *exec.ExitError with the given stderr and exit
// code, so the classifier is tested against the real error shape rather than a
// hand-built stub. Returns the Output() form (stderr on ExitError.Stderr) and
// the CombinedOutput() form (stderr folded into stdout, ExitError.Stderr empty)
// — classifyHostErr has to cope with both.
func fakeFailure(t *testing.T, stderr string, code int) (outErr error, combined []byte, combinedErr error) {
	t.Helper()
	script := "printf '%s\\n' " + shellQuote(stderr) + " >&2; exit " + itoa(code)

	_, outErr = exec.Command("sh", "-c", script).Output()
	if outErr == nil {
		t.Fatal("fixture should have failed")
	}
	combined, combinedErr = exec.Command("sh", "-c", script).CombinedOutput()
	if combinedErr == nil {
		t.Fatal("fixture should have failed")
	}
	return outErr, combined, combinedErr
}

func shellQuote(s string) string { return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'" }

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for ; n > 0; n /= 10 {
		b = append([]byte{byte('0' + n%10)}, b...)
	}
	return string(b)
}

// TestClassifyHostErr covers the failure contract: routing through nsenter
// means a missing host binary and an unreachable namespace both arrive as
// ExitErrors, and they must stay distinguishable — they have different
// remediations (install the tool vs. fix the deploy profile).
func TestClassifyHostErr(t *testing.T) {
	cases := []struct {
		name    string
		stderr  string
		code    int
		want    error // sentinel expected via errors.Is; nil = passed through
		wantMsg string
	}{
		{
			name:    "host binary missing",
			stderr:  "nsenter: failed to execute zfs: No such file or directory",
			code:    127,
			want:    ErrHostBinaryNotFound,
			wantMsg: `the host must provide "zfs"`,
		},
		{
			name:    "namespace unreachable — no pid:host",
			stderr:  "nsenter: cannot open /proc/1/ns/mnt: Permission denied",
			code:    1,
			want:    ErrHostNamespace,
			wantMsg: "pid:host and CAP_SYS_ADMIN",
		},
		{
			name:    "namespace unreachable — no such process",
			stderr:  "nsenter: cannot open /proc/1/ns/mnt: No such file or directory",
			code:    1,
			want:    ErrHostNamespace,
			wantMsg: "all host commands will fail",
		},
		{
			// The target binary ran and failed on its own terms. That is a
			// real result, not a deployment fault — it must not be relabelled.
			name:   "target binary's own failure passes through",
			stderr: "cannot open 'nope': no such pool",
			code:   1,
			want:   nil,
		},
		{
			// "nsenter: " appears, but as a substring mid-line rather than the
			// prefix nsenter actually writes. Searching the whole blob for the
			// substring would turn this real target failure into a deployment
			// fault; only a line-leading match counts.
			name:   "target failure that merely mentions nsenter passes through",
			stderr: "zpool: cannot open '/dev/zfs': try running under nsenter: not permitted",
			code:   1,
			want:   nil,
		},
		{
			// Real nsenter diagnostics are not always the first line — on the
			// CombinedOutput path the target's own output precedes them.
			name:    "nsenter diagnostic on a later line is still found",
			stderr:  "warning from the target binary\nnsenter: failed to execute zfs: No such file or directory",
			code:    127,
			want:    ErrHostBinaryNotFound,
			wantMsg: `the host must provide "zfs"`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			outErr, combined, combinedErr := fakeFailure(t, tc.stderr, tc.code)

			for _, variant := range []struct {
				label  string
				got    error
				stderr []byte
			}{
				{"Output", classifyHostErr("zfs", outErr, nil), nil},
				{"CombinedOutput", classifyHostErr("zfs", combinedErr, combined), combined},
			} {
				if tc.want == nil {
					// Passed through unchanged: still an ExitError, and not
					// tagged with either deployment sentinel.
					var exitErr *exec.ExitError
					if !errors.As(variant.got, &exitErr) {
						t.Errorf("%s: got %v, want the original ExitError", variant.label, variant.got)
					}
					if errors.Is(variant.got, ErrHostBinaryNotFound) || errors.Is(variant.got, ErrHostNamespace) {
						t.Errorf("%s: target failure misclassified as a deployment fault: %v", variant.label, variant.got)
					}
					continue
				}
				if !errors.Is(variant.got, tc.want) {
					t.Errorf("%s: got %v, want errors.Is(_, %v)", variant.label, variant.got, tc.want)
				}
				if !strings.Contains(variant.got.Error(), tc.wantMsg) {
					t.Errorf("%s: message %q lacks remediation hint %q", variant.label, variant.got, tc.wantMsg)
				}
			}
		})
	}
}

func TestClassifyHostErr_NilAndMissingNsenter(t *testing.T) {
	if err := classifyHostErr("zfs", nil, nil); err != nil {
		t.Errorf("nil error must stay nil, got %v", err)
	}

	// nsenter itself absent — not an ExitError. That is an image-build
	// regression, and must not be reported as a host problem.
	_, err := exec.Command("definitely-not-a-real-binary-xyz").Output()
	if err == nil {
		t.Skip("fixture binary unexpectedly exists")
	}
	got := classifyHostErr("zfs", err, nil)
	if errors.Is(got, ErrHostBinaryNotFound) || errors.Is(got, ErrHostNamespace) {
		t.Errorf("missing nsenter must not be classified as a host fault: %v", got)
	}
	if !strings.Contains(got.Error(), "running nsenter") {
		t.Errorf("message %q should point at nsenter", got)
	}
}

// TestArgvContract pins the exact command line of every host operation. This
// is the package's safety contract made executable: the probe runs only these
// command shapes — all read-only except hdparm -y — so any change to what the
// probe can execute on the host must show up as a diff in this table and get
// reviewed as such. (`zfs mount` in particular must never grow a dataset
// argument: with one it mounts, without one it only lists.)
func TestArgvContract(t *testing.T) {
	since := time.Date(2026, 7, 13, 10, 0, 0, 0, time.UTC)
	until := time.Date(2026, 7, 13, 10, 5, 0, 500, time.UTC)

	cases := []struct {
		name string
		cmd  *exec.Cmd
		want []string
	}{
		{
			name: "smartctl info (bundled, direct)",
			cmd:  smartctlInfoCmd(context.Background(), "/dev/sda"),
			want: []string{"smartctl", "--json", "--nocheck=standby", "--device=sat", "--info", "/dev/sda"},
		},
		{
			name: "hdparm standby (host)",
			cmd:  hdparmStandbyCmd(context.Background(), "/dev/sda"),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "hdparm", "-y", "/dev/sda"},
		},
		{
			name: "blkid export (host)",
			cmd:  blkidCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "blkid", "-o", "export"},
		},
		{
			name: "zfs mount list (host)",
			cmd:  zfsMountCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "zfs", "mount", "-j"},
		},
		{
			name: "zpool status (host)",
			cmd:  zpoolStatusCmd(context.Background(), "tank"),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "zpool", "status", "-LP", "-t", "tank"},
		},
		{
			name: "zpool events follower (host)",
			cmd:  zpoolEventsFollowCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "zpool", "events", "-f", "-v"},
		},
		{
			name: "journalctl window (host)",
			cmd:  journalctlCmd(context.Background(), since, until),
			want: []string{
				"nsenter", "--target", "1", "--mount", "--",
				"journalctl",
				"--since", "@1783936800",
				"--until", "@1783937101", // rounded up, so the last instant stays in

				"--output", "json",
				"--no-pager",
			},
		},

		// Version probes. Each must print a banner and exit — in particular
		// `blkid -V` must never become plain `blkid`, which raw-probes every
		// block device and would put megabytes of reads on the startup path.
		{
			name: "zfs version (host)",
			cmd:  zfsVersionCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "zfs", "version"},
		},
		{
			name: "zpool version (host)",
			cmd:  zpoolVersionCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "zpool", "version"},
		},
		{
			name: "blkid version (host)",
			cmd:  blkidVersionCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "blkid", "-V"},
		},
		{
			name: "hdparm version (host)",
			cmd:  hdparmVersionCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "hdparm", "-V"},
		},
		{
			name: "journalctl version (host)",
			cmd:  journalctlVersionCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "journalctl", "--version"},
		},
		{
			name: "openSeaChest EPC settings (host)",
			cmd:  openSeaChestEPCCmd(context.Background(), "/dev/sg3"),
			want: []string{
				"nsenter", "--target", "1", "--mount", "--",
				"openSeaChest_PowerControl", "-d", "/dev/sg3", "--showEPCSettings",
			},
		},
		{
			name: "openSeaChest version (host)",
			cmd:  openSeaChestVersionCmd(context.Background()),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "openSeaChest_PowerControl", "--version"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := append([]string{}, tc.cmd.Args...)
			// Args[0] may be resolved to an absolute path; compare by base name.
			if i := strings.LastIndexByte(got[0], '/'); i >= 0 {
				got[0] = got[0][i+1:]
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Errorf("argv = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestDeviceValidation rejects anything that isn't a flat /dev node before it
// can reach a host binary's argv — option-like strings, traversal, nesting.
func TestDeviceValidation(t *testing.T) {
	valid := []string{
		"/dev/sda", "/dev/nvme0n1", "/dev/sdaa", "/dev/sda1", "/dev/SDA",
		// A DEVICES allowlist may legitimately use any of the kernel's stable
		// names; rejecting these breaks smartctl polling and /sleep for every
		// drive so configured.
		"/dev/disk/by-id/ata-ST4000VN008_ABC123",
		"/dev/disk/by-id/wwn-0x5000c500abc",
		"/dev/disk/by-path/pci-0000:00:17.0-ata-1",
		"/dev/mapper/luks-abc",
	}
	for _, d := range valid {
		if err := ValidateDevice(d); err != nil {
			t.Errorf("ValidateDevice(%q) = %v, want nil", d, err)
		}
	}

	invalid := []string{
		"", "sda", "/dev/", "/dev/sda1/../sdb", "/dev/../etc/passwd",
		"-y", "--flag", "/dev/sda -y", "/dev/sda\n", "/dev/sda/",
		"/dev/-y", "/dev/disk/-y", "/dev/sda;rm", "/dev/sda$(rm)", "//dev/sda",
	}
	for _, d := range invalid {
		if err := ValidateDevice(d); err == nil {
			t.Errorf("ValidateDevice(%q) = nil, want error", d)
		}
	}

	if _, _, err := SmartctlInfo("--flag"); err == nil {
		t.Error("SmartctlInfo with option-like device must fail validation")
	}
	if _, err := HdparmStandby("--flag"); err == nil {
		t.Error("HdparmStandby with option-like device must fail validation")
	}
	if _, err := OpenSeaChestEPC("--flag"); err == nil {
		t.Error("OpenSeaChestEPC with option-like device must fail validation")
	}
}

// TestPoolValidation enforces the ZFS pool-name charset with a leading letter,
// so a pool name can never be parsed as a flag by the host's zpool.
func TestPoolValidation(t *testing.T) {
	valid := []string{"tank", "pool2", "a", "my-pool.2:x", "My_Pool"}
	for _, p := range valid {
		if err := validatePool(p); err != nil {
			t.Errorf("validatePool(%q) = %v, want nil", p, err)
		}
	}

	invalid := []string{"", "-flag", "--flag", "2pool", "tank pool", "tank/dataset", "tank\n", "$(rm)"}
	for _, p := range invalid {
		if err := validatePool(p); err == nil {
			t.Errorf("validatePool(%q) = nil, want error", p)
		}
	}

	if _, err := ZpoolStatus("--flag"); err == nil {
		t.Error("ZpoolStatus with option-like pool must fail validation")
	}
}
