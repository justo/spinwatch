package pool

import (
	"testing"
)

func TestParseBlkidOutput(t *testing.T) {
	input := `DEVNAME=/dev/sda
PTUUID=abc123
PTTYPE=gpt
TYPE=gpt

DEVNAME=/dev/sda1
UUID=11111111-1111-1111-1111-111111111111
LABEL=data
TYPE=zfs_member
PARTUUID=aaaa-bbbb

DEVNAME=/dev/sdb1
UUID=22222222-2222-2222-2222-222222222222
LABEL=data
TYPE=zfs_member
PARTUUID=cccc-dddd

DEVNAME=/dev/sdd1
UUID=33333333-3333-3333-3333-333333333333
LABEL=archive
TYPE=zfs_member
PARTUUID=eeee-ffff

DEVNAME=/dev/sdc1
UUID=44444444-4444-4444-4444-444444444444
TYPE=ext4
`

	m := parseBlkidOutput([]byte(input))

	cases := []struct{ dev, want string }{
		{"/dev/sda", "data"},
		{"/dev/sdb", "data"},
		{"/dev/sdd", "archive"},
	}
	for _, c := range cases {
		if got := m[c.dev]; got != c.want {
			t.Errorf("m[%q] = %q, want %q", c.dev, got, c.want)
		}
	}
	// non-ZFS device should not appear
	if _, ok := m["/dev/sdc"]; ok {
		t.Error("ext4 device should not appear in pool map")
	}
	// gpt partition table entry should not appear
	if _, ok := m["/dev/sda1"]; ok {
		t.Error("partition path should be mapped to parent device, not kept as-is")
	}
}

func TestParentDevice(t *testing.T) {
	cases := []struct{ in, want string }{
		{"/dev/sda1", "/dev/sda"},
		{"/dev/sda", "/dev/sda"},
		{"/dev/sdb12", "/dev/sdb"},
		{"/dev/nvme0n1p1", "/dev/nvme0n1"},
		{"/dev/mmcblk0p2", "/dev/mmcblk0"},
	}
	for _, c := range cases {
		if got := parentDevice(c.in); got != c.want {
			t.Errorf("parentDevice(%q) = %q, want %q", c.in, got, c.want)
		}
	}
}
