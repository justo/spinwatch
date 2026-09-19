package drives

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// --- parseBlkidOutput ---

func TestParseBlkidOutput_Empty(t *testing.T) {
	result, _ := parseBlkidOutput([]byte(""))
	if len(result) != 0 {
		t.Errorf("empty input: expected empty map, got %v", result)
	}
}

func TestParseBlkidOutput_SingleZFSMember(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
TYPE=zfs_member
`)
	result, _ := parseBlkidOutput(input)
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
	result, _ := parseBlkidOutput(input)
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
	result, _ := parseBlkidOutput(input)
	want := map[string]string{"/dev/sdc": "tank"}
	if !reflect.DeepEqual(result, want) {
		t.Errorf("got %v, want %v", result, want)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingLabel(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
TYPE=zfs_member
`)
	result, _ := parseBlkidOutput(input)
	if len(result) != 0 {
		t.Errorf("missing LABEL: expected empty, got %v", result)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingDevname(t *testing.T) {
	input := []byte(`LABEL=tank
TYPE=zfs_member
`)
	result, _ := parseBlkidOutput(input)
	if len(result) != 0 {
		t.Errorf("missing DEVNAME: expected empty, got %v", result)
	}
}

func TestParseBlkidOutput_SkipsStanzaMissingType(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
`)
	result, _ := parseBlkidOutput(input)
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
	result, _ := parseBlkidOutput(input)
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
	result, _ := parseBlkidOutput(input)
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
	result, _ := parseBlkidOutput(input)
	if len(result) != 1 {
		t.Fatalf("expected 1 entry for /dev/sda, got %v", result)
	}
	if _, ok := result["/dev/sda"]; !ok {
		t.Errorf("expected /dev/sda in result, got %v", result)
	}
}

// --- partuuid aliases (#287) ---

func TestParseBlkidOutput_AliasesPartUUIDToWholeDisk(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
TYPE=zfs_member
PARTUUID=11111111-2222-3333-4444-555555555555

DEVNAME=/dev/sdb1
LABEL=tank
TYPE=zfs_member
PARTUUID=66666666-7777-8888-9999-aaaaaaaaaaaa
`)
	_, aliases := parseBlkidOutput(input)
	want := map[string]string{
		"/dev/disk/by-partuuid/11111111-2222-3333-4444-555555555555": "/dev/sda",
		"/dev/disk/by-partuuid/66666666-7777-8888-9999-aaaaaaaaaaaa": "/dev/sdb",
	}
	if !reflect.DeepEqual(aliases, want) {
		t.Errorf("got %v, want %v", aliases, want)
	}
}

func TestParseBlkidOutput_NoAliasWithoutPartUUID(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=tank
TYPE=zfs_member
`)
	if _, aliases := parseBlkidOutput(input); len(aliases) != 0 {
		t.Errorf("no PARTUUID: expected empty aliases, got %v", aliases)
	}
}

// A non-ZFS partition carries a PARTUUID too. Aliasing it would let a foreign
// device be attributed to a pool member.
func TestParseBlkidOutput_NoAliasForNonZFSMember(t *testing.T) {
	input := []byte(`DEVNAME=/dev/sda1
LABEL=boot
TYPE=vfat
PARTUUID=11111111-2222-3333-4444-555555555555
`)
	if _, aliases := parseBlkidOutput(input); len(aliases) != 0 {
		t.Errorf("non-ZFS stanza: expected empty aliases, got %v", aliases)
	}
}

func TestResolveMemberPath(t *testing.T) {
	aliases := map[string]string{
		"/dev/disk/by-partuuid/11111111-2222-3333-4444-555555555555": "/dev/sda",
	}
	tests := []struct {
		name string
		path string
		want string
	}{
		// The whole point: the drive is gone, so the link is gone with it and
		// only the startup pairing can still place it.
		{"departed member via blkid pairing",
			"/dev/disk/by-partuuid/11111111-2222-3333-4444-555555555555", "/dev/sda"},
		{"kernel name passes through", "/dev/sdb1", "/dev/sdb1"},
		// zpool names a fully removed device by GUID; nothing can place that.
		{"unknown path is left alone", "12345678901234567890", "12345678901234567890"},
		{"unknown link is left alone",
			"/dev/disk/by-partuuid/99999999-9999-9999-9999-999999999999",
			"/dev/disk/by-partuuid/99999999-9999-9999-9999-999999999999"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := ResolveMemberPath(tc.path, aliases); got != tc.want {
				t.Errorf("ResolveMemberPath(%q) = %q, want %q", tc.path, got, tc.want)
			}
		})
	}
}

// A link that still resolves wins over the startup pairing: the filesystem is
// current, and blkid's answer is as old as the probe.
func TestResolveMemberPath_LiveLinkBeatsStalePairing(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "sdz1")
	if err := os.WriteFile(target, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if got := ResolveMemberPath(link, map[string]string{link: "/dev/sda"}); got != target {
		t.Errorf("ResolveMemberPath(%q) = %q, want the link target %q", link, got, target)
	}
}

// --- datasetsFromMount ---

func mountpointsOf(table map[string]string) []string {
	paths := make([]string, 0, len(table))
	for mountpoint := range table {
		paths = append(paths, mountpoint)
	}
	return paths
}

func TestDatasetsFromMount_Basic(t *testing.T) {
	mounted := zfsMountOutput{
		Datasets: map[string]zfsDataset{
			"tank":      {Mountpoint: "/mnt/tank", Filesystem: "tank"},
			"tank/data": {Mountpoint: "/mnt/tank/data", Filesystem: "tank/data"},
			"pool2":     {Mountpoint: "/mnt/pool2", Filesystem: "pool2"},
			"syspool":   {Mountpoint: "/", Filesystem: "syspool"},
		},
	}
	monitored := map[string]bool{"tank": true, "pool2": true}
	got := datasetsFromMount(mounted, monitored)

	want := map[string]string{
		"/mnt/tank":      "tank",
		"/mnt/tank/data": "tank/data",
		"/mnt/pool2":     "pool2",
	}
	if len(got) != len(want) {
		t.Fatalf("got %d entries, want %d: %v", len(got), len(want), got)
	}
	for mountpoint, dataset := range want {
		if got[mountpoint] != dataset {
			t.Errorf("got[%q] = %q, want %q", mountpoint, got[mountpoint], dataset)
		}
	}
}

// When two datasets share a configured mountpoint (e.g. after a pool
// migration), only the one actually mounted appears — `zfs mount -j` omits
// unmounted datasets entirely.
func TestDatasetsFromMount_DuplicateMountpoint(t *testing.T) {
	// tank/apps is configured for /mnt/.apps but lost the mount to pool2/apps
	// after migration, so it is absent from the output.
	mounted := zfsMountOutput{
		Datasets: map[string]zfsDataset{
			"pool2/apps": {Mountpoint: "/mnt/.apps", Filesystem: "pool2/apps"},
			"tank":       {Mountpoint: "/mnt/tank", Filesystem: "tank"},
		},
	}
	got := datasetsFromMount(mounted, map[string]bool{"tank": true})

	if len(got) != 1 || got["/mnt/tank"] != "tank" {
		t.Errorf("got %v, want {/mnt/tank: tank}", got)
	}
}

func TestDatasetsFromMount_EmptyMountpointSkipped(t *testing.T) {
	mounted := zfsMountOutput{
		Datasets: map[string]zfsDataset{
			"tank":      {Mountpoint: "/mnt/tank", Filesystem: "tank"},
			"tank/data": {Mountpoint: "", Filesystem: "tank/data"},
		},
	}
	got := datasetsFromMount(mounted, map[string]bool{"tank": true})

	if paths := mountpointsOf(got); len(paths) != 1 || paths[0] != "/mnt/tank" {
		t.Errorf("got %v, want [/mnt/tank]", paths)
	}
}

func TestDatasetsFromMount_NoMatchingPools(t *testing.T) {
	mounted := zfsMountOutput{
		Datasets: map[string]zfsDataset{
			"tank": {Mountpoint: "/mnt/tank", Filesystem: "tank"},
		},
	}
	if got := datasetsFromMount(mounted, map[string]bool{"pool2": true}); len(got) != 0 {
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
		// NVMe namespace with no partition suffix: this IS the whole device and
		// must be returned unchanged. Previously it was stripped to
		// "/dev/nvme0n" — accepted as a heuristic limitation while blkid, which
		// only ever reports partitions for ZFS members, was the sole caller.
		// #209 added a second one: zpool vdevs, where a pool built on raw disks
		// names members without a partition suffix.
		{"/dev/nvme0n1", "/dev/nvme0n1"},
		{"/dev/nvme12n3", "/dev/nvme12n3"},
		// Other schemes that separate the partition with `p` after a digit. The
		// NVMe rule above is a regexp, so these need the general guard too.
		{"/dev/mmcblk0p1", "/dev/mmcblk0"},
		{"/dev/md0p1", "/dev/md0"},
		{"/dev/loop0p1", "/dev/loop0"},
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

// --- ResolveAllowlistPools ---

// devTree builds a fake /dev: real files for the kernel nodes, plus a by-id
// directory of symlinks pointing at them. EvalSymlinks needs the targets to
// exist, so this cannot be done with string fixtures alone.
func devTree(t *testing.T, nodes []string, links map[string]string) string {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatalf("resolving temp dir: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(root, "by-id"), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	for _, n := range nodes {
		if err := os.WriteFile(filepath.Join(root, n), nil, 0o644); err != nil {
			t.Fatalf("writing node %s: %v", n, err)
		}
	}
	for link, target := range links {
		if err := os.Symlink(filepath.Join(root, target), filepath.Join(root, "by-id", link)); err != nil {
			t.Fatalf("linking %s: %v", link, err)
		}
	}
	return root
}

// A stable-name allowlist entry must end up carrying its pool. Without the
// alias the entry never matches a blkid key and the drive reports an empty
// pool — while looking otherwise healthy, which is the failure this guards.
func TestResolveAllowlistPools_StableNames(t *testing.T) {
	root := devTree(t,
		[]string{"sda", "sdb1", "sdc"},
		map[string]string{
			"ata-DISK_A":       "sda",
			"ata-DISK_B-part1": "sdb1", // partition symlink → whole-disk key
			"ata-DISK_C":       "sdc",  // resolves, but blkid never saw sdc
		},
	)
	byID := func(name string) string { return filepath.Join(root, "by-id", name) }

	pools := map[string]string{
		filepath.Join(root, "sda"): "tank",
		filepath.Join(root, "sdb"): "pool2",
	}
	allowlist := []string{
		byID("ata-DISK_A"),
		byID("ata-DISK_B-part1"),
		byID("ata-DISK_C"),
		filepath.Join(root, "sda"),  // already a key — must not be disturbed
		filepath.Join(root, "nope"), // dangling: no such path at all
	}

	ResolveAllowlistPools(pools, allowlist)

	want := map[string]string{
		filepath.Join(root, "sda"): "tank",
		filepath.Join(root, "sdb"): "pool2",
		byID("ata-DISK_A"):         "tank",
		byID("ata-DISK_B-part1"):   "pool2",
	}
	if !reflect.DeepEqual(pools, want) {
		t.Errorf("pools = %v, want %v", pools, want)
	}

	// Aliases are extra keys for the same pools, so the pool list is unchanged.
	if got := PoolNames(pools); !reflect.DeepEqual(got, []string{"pool2", "tank"}) {
		t.Errorf("PoolNames = %v, want [pool2 tank]", got)
	}
}

func TestResolveAllowlistPools_NoPoolsIsNoop(t *testing.T) {
	pools := map[string]string{}
	ResolveAllowlistPools(pools, []string{"/dev/disk/by-id/ata-DISK_A"})
	if len(pools) != 0 {
		t.Errorf("pools = %v, want empty", pools)
	}
}
