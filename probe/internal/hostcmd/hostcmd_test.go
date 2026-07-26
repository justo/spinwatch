package hostcmd

import (
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"
)

// TestArgvContract pins the exact command line of every host operation. This
// is the package's safety contract made executable: the probe runs only these
// command shapes — all read-only except hdparm -y — so any change to what the
// probe can execute on the host must show up as a diff in this table and get
// reviewed as such. (`zfs mount` in particular must never grow a dataset
// argument: with one it mounts, without one it only lists.)
func TestArgvContract(t *testing.T) {
	since := time.Date(2026, 7, 13, 10, 0, 0, 0, time.Local)
	until := time.Date(2026, 7, 13, 10, 5, 0, 0, time.Local)

	cases := []struct {
		name string
		cmd  *exec.Cmd
		want []string
	}{
		{
			name: "smartctl info (bundled, direct)",
			cmd:  smartctlInfoCmd("/dev/sda"),
			want: []string{"smartctl", "--json", "--nocheck=standby", "--device=sat", "--info", "/dev/sda"},
		},
		{
			name: "hdparm standby (host)",
			cmd:  hdparmStandbyCmd("/dev/sda"),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "hdparm", "-y", "/dev/sda"},
		},
		{
			name: "blkid export (host)",
			cmd:  blkidCmd(),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "blkid", "-o", "export"},
		},
		{
			name: "zfs mount list (host)",
			cmd:  zfsMountCmd(),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "zfs", "mount", "-j"},
		},
		{
			name: "zpool status (host)",
			cmd:  zpoolStatusCmd("tank"),
			want: []string{"nsenter", "--target", "1", "--mount", "--", "zpool", "status", "-t", "tank"},
		},
		{
			name: "journalctl window (host)",
			cmd:  journalctlCmd(since, until),
			want: []string{
				"nsenter", "--target", "1", "--mount", "--",
				"journalctl",
				"--since", "2026-07-13 10:00:00",
				"--until", "2026-07-13 10:05:00",
				"--output", "json",
				"--no-pager",
			},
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
		if err := validDevice(d); err != nil {
			t.Errorf("validDevice(%q) = %v, want nil", d, err)
		}
	}

	invalid := []string{
		"", "sda", "/dev/", "/dev/sda1/../sdb", "/dev/../etc/passwd",
		"-y", "--flag", "/dev/sda -y", "/dev/sda\n", "/dev/sda/",
		"/dev/-y", "/dev/disk/-y", "/dev/sda;rm", "/dev/sda$(rm)", "//dev/sda",
	}
	for _, d := range invalid {
		if err := validDevice(d); err == nil {
			t.Errorf("validDevice(%q) = nil, want error", d)
		}
	}

	if _, _, err := SmartctlInfo("--flag"); err == nil {
		t.Error("SmartctlInfo with option-like device must fail validation")
	}
	if _, err := HdparmStandby("--flag"); err == nil {
		t.Error("HdparmStandby with option-like device must fail validation")
	}
}

// TestPoolValidation enforces the ZFS pool-name charset with a leading letter,
// so a pool name can never be parsed as a flag by the host's zpool.
func TestPoolValidation(t *testing.T) {
	valid := []string{"tank", "pool2", "a", "my-pool.2:x", "My_Pool"}
	for _, p := range valid {
		if err := validPool(p); err != nil {
			t.Errorf("validPool(%q) = %v, want nil", p, err)
		}
	}

	invalid := []string{"", "-flag", "--flag", "2pool", "tank pool", "tank/dataset", "tank\n", "$(rm)"}
	for _, p := range invalid {
		if err := validPool(p); err == nil {
			t.Errorf("validPool(%q) = nil, want error", p)
		}
	}

	if _, err := ZpoolStatus("--flag"); err == nil {
		t.Error("ZpoolStatus with option-like pool must fail validation")
	}
}
