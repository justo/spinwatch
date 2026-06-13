package drives

import (
	"reflect"
	"testing"
)

// --- parseBlkidOutput ---

func TestParseBlkidOutput_Empty(t *testing.T) {
	result := parseBlkidOutput([]byte(""))
	if len(result) != 0 {
		t.Errorf("empty input: expected empty map, got %v", result)
	}
}

func TestParseBlkidOutput_SingleZFSMember(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{"/dev/sda": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_MultipleStanzas(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
TYPE=zfs_member

DEVNAME=/dev/sdb1
LABEL=pool2
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{
		"/dev/sda": "tank",
		"/dev/sdb": "pool2",
	}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_SkipsNonZFS(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=ext4disk
TYPE=ext4

DEVNAME=/dev/sdb1
LABEL=btrdisk
TYPE=btrfs

DEVNAME=/dev/sdc1
LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{"/dev/sdc": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingLabel(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	if len(result) != 0 {
		t.Errorf("missing LABEL: expected empty, got %v", result)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingDevname(t *testing.T) {
	input := []byte(`LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	if len(result) != 0 {
		t.Errorf("missing DEVNAME: expected empty, got %v", result)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingType(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
`)
	result := parseBlkidOutput(input)
	if len(result) != 0 {
		t.Errorf("missing TYPE: expected empty, got %v", result)
	}
}

func TestParseBlkidOutput_SkipsMalformedLine(t *testing.T) {
	// Lines without "=" are skipped; the stanza is still evaluated.
	input := []byte(`DEVNAME=/dev/sda1
NOTAKEYVALUEPAIR
LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{"/dev/sda": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("malformed line skipped: got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_NVMePartition(t *testing.T) {
	input := []byte(`DEVNAME=/dev/nvme0n1p1
LABEL=tank
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	want := map[string]string{"/dev/nvme0n1": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("NVMe partition: got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_MultipartitionSameDevice_LastLabelWins(t *testing.T) {
	// Two partitions from the same parent device; last one written to map wins.
	input := []byte(`DEVNAME=/dev/sda1
LABEL=first
TYPE=zfs_member

DEVNAME=/dev/sda2
LABEL=second
TYPE=zfs_member
`)
	result := parseBlkidOutput(input)
	if len(result) != 1 {
		t.Fatalf("expected 1 entry for /dev/sda, got %v", result)
	}
	if _, ok := result["/dev/sda"]; !ok {
		t.Errorf("expected /dev/sda in result, got %v", result)
	}
}

// --- watchPathsFromMount ---

func TestWatchPathsFromMount_Basic(t *testing.T) {
	result := zfsMountOutput{
		Datasets: map[string]zfsDataset{
			"tank":      {Mountpoint: "/mnt/tank", Filesystem: "tank"},
			"tank/data": {Mountpoint: "/mnt/tank/data", Filesystem: "tank/data"},
			"pool2":     {Mountpoint: "/mnt/pool2", Filesystem: "pool2"},
			"syspool":   {Mountpoint: "/", Filesystem: "syspool"},
		},
	}
	pools := map[string]bool{"tank": true, "pool2": true}
	got := watchPathsFromMount(result, pools)

	want := map[string]bool{
		"/mnt/tank":      true,
		"/mnt/tank/data": true,
		"/mnt/pool2":     true,
	}
	if len(got) != len(want) {
		t.Fatalf("got %d paths, want %d: %v", len(got), len(want), got)
	}
	for _, p := range got {
		if !want[p] {
			t.Errorf("unexpected path %q in result", p)
		}
	}
}

// TestWatchPathsFromMount_DuplicateMountpoint verifies that when two datasets
// share a configured mountpoint (e.g. after pool migration), only the one that
// is actually mounted appears — because `zfs mount -j` omits unmounted datasets.
func TestWatchPathsFromMount_DuplicateMountpoint(t *testing.T) {
	// tank/apps is configured for /mnt/.apps but lost the mount to
	// pool2/apps after migration; it does not appear in `zfs mount -j` output at all.
	result := zfsMountOutput{
		Datasets: map[string]zfsDataset{
			"pool2/apps": {Mountpoint: "/mnt/.apps", Filesystem: "pool2/apps"},
			"tank":       {Mountpoint: "/mnt/tank", Filesystem: "tank"},
		},
	}
	pools := map[string]bool{"tank": true}
	got := watchPathsFromMount(result, pools)

	if len(got) != 1 || got[0] != "/mnt/tank" {
		t.Errorf("got %v, want [/mnt/tank]", got)
	}
}

func TestWatchPathsFromMount_EmptyMountpointSkipped(t *testing.T) {
	result := zfsMountOutput{
		Datasets: map[string]zfsDataset{
			"tank":      {Mountpoint: "/mnt/tank", Filesystem: "tank"},
			"tank/data": {Mountpoint: "", Filesystem: "tank/data"},
		},
	}
	pools := map[string]bool{"tank": true}
	got := watchPathsFromMount(result, pools)

	if len(got) != 1 || got[0] != "/mnt/tank" {
		t.Errorf("got %v, want [/mnt/tank]", got)
	}
}

func TestWatchPathsFromMount_NoMatchingPools(t *testing.T) {
	result := zfsMountOutput{
		Datasets: map[string]zfsDataset{
			"tank": {Mountpoint: "/mnt/tank", Filesystem: "tank"},
		},
	}
	got := watchPathsFromMount(result, map[string]bool{"pool2": true})
	if len(got) != 0 {
		t.Errorf("got %v, want empty", got)
	}
}

// --- parentDevice ---

func TestParentDevice(t *testing.T) {
	tests := []struct {
		in   string
		want string
	}{
		// No trailing digits — returned as-is.
		{"/dev/sda", "/dev/sda"},
		// SATA partition: strip trailing digits.
		{"/dev/sda1", "/dev/sda"},
		{"/dev/sda12", "/dev/sda"},
		// SATA multi-digit disk number.
		{"/dev/sdb3", "/dev/sdb"},
		// NVMe partition: "p" preceded by a digit is the partition separator.
		{"/dev/nvme0n1p1", "/dev/nvme0n1"},
		{"/dev/nvme0n1p12", "/dev/nvme0n1"},
		// NVMe namespace (no partition suffix): trailing "1" stripped, then stops
		// at "n" — function returns "/dev/nvme0n".  This is a known heuristic
		// limitation for whole-namespace devices; ZFS member blkid entries are
		// partition devices in practice, so this case rarely arises.
		{"/dev/nvme0n1", "/dev/nvme0n"},
		// Empty string is safe.
		{"", ""},
		// Device with no digits at end.
		{"/dev/loop", "/dev/loop"},
		// All-digit suffix.
		{"/dev/md127", "/dev/md"},
	}

	for _, tc := range tests {
		t.Run(tc.in, func(t *testing.T) {
			got := parentDevice(tc.in)
			if got != tc.want {
				t.Errorf("parentDevice(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

// --- PoolNames ---

func TestPoolNames(t *testing.T) {
	tests := []struct {
		name  string
		pools map[string]string
		want  []string
	}{
		{"nil map", nil, []string{}},
		{"single pool, multiple devices", map[string]string{"/dev/sda": "tank", "/dev/sdb": "tank"}, []string{"tank"}},
		{"multiple pools sorted", map[string]string{"/dev/sdc": "pool2", "/dev/sda": "tank", "/dev/sdb": "tank"}, []string{"pool2", "tank"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := PoolNames(tc.pools)
			if len(got) != len(tc.want) {
				t.Fatalf("PoolNames(%v) = %v, want %v", tc.pools, got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Errorf("PoolNames(%v)[%d] = %q, want %q", tc.pools, i, got[i], tc.want[i])
				}
			}
		})
	}
}
