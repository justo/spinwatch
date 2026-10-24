package drives

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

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
		// only the remembered alias can still place it.
		{"departed member via partuuid alias",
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

// A link that still resolves wins over the remembered alias: the filesystem is
// current, and the alias may be from a drive since replaced.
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

// --- datasetsFromMounts ---

func mounts(t *testing.T, info string) []mounttable.Mount {
	t.Helper()
	parsed, err := mounttable.Parse(strings.NewReader(info))
	if err != nil {
		t.Fatal(err)
	}
	return parsed
}

func TestDatasetsFromMounts_Basic(t *testing.T) {
	got := datasetsFromMounts(mounts(t, ""+
		"29 1 0:26 / / ro - zfs syspool ro\n"+
		"63 29 0:54 / /mnt/tank rw - zfs tank rw\n"+
		"65 63 0:55 / /mnt/tank/data rw - zfs tank/data rw\n"+
		"67 29 0:56 / /mnt/pool2 rw - zfs pool2 rw\n"+
		"68 29 0:20 / /tmp rw - tmpfs tmpfs rw\n"),
		map[string]bool{"tank": true, "pool2": true})

	want := map[string]string{
		"/mnt/tank":      "tank",
		"/mnt/tank/data": "tank/data",
		"/mnt/pool2":     "pool2",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

// When two datasets share a mountpoint (e.g. after a pool migration), only the
// one a path lookup reaches may appear.
func TestDatasetsFromMounts_DuplicateMountpoint(t *testing.T) {
	got := datasetsFromMounts(mounts(t, ""+
		"63 35 0:54 / /mnt/.apps rw - zfs tank/apps rw\n"+
		"64 63 0:55 / /mnt/.apps rw - zfs pool2/apps rw\n"),
		map[string]bool{"tank": true, "pool2": true})

	if len(got) != 1 || got["/mnt/.apps"] != "pool2/apps" {
		t.Errorf("got %v, want {/mnt/.apps: pool2/apps}", got)
	}
}

// `zfs mount` leaves out automounted snapshots, so watch paths must too.
func TestDatasetsFromMounts_SnapshotSkipped(t *testing.T) {
	got := datasetsFromMounts(mounts(t, ""+
		"63 35 0:54 / /mnt/tank rw - zfs tank rw\n"+
		"90 63 0:80 / /mnt/tank/.zfs/snapshot/daily rw - zfs tank@daily rw\n"),
		map[string]bool{"tank": true})

	if paths := mountpointsOf(got); len(paths) != 1 || paths[0] != "/mnt/tank" {
		t.Errorf("got %v, want [/mnt/tank]", paths)
	}
}

func TestDatasetsFromMounts_NoMatchingPools(t *testing.T) {
	got := datasetsFromMounts(mounts(t, "63 35 0:54 / /mnt/tank rw - zfs tank rw\n"), map[string]bool{"pool2": true})
	if len(got) != 0 {
		t.Errorf("got %v, want empty", got)
	}
}

func mountpointsOf(table map[string]string) []string {
	paths := make([]string, 0, len(table))
	for mountpoint := range table {
		paths = append(paths, mountpoint)
	}
	return paths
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
		// must be returned unchanged — a pool built on raw disks names members
		// this way in zpool vdevs (#209).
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
// alias the entry never matches a kernel-name key and the drive reports an empty
// pool — while looking otherwise healthy, which is the failure this guards.
func TestResolveAllowlistPools_StableNames(t *testing.T) {
	root := devTree(t,
		[]string{"sda", "sdb1", "sdc"},
		map[string]string{
			"ata-DISK_A":       "sda",
			"ata-DISK_B-part1": "sdb1", // partition symlink → whole-disk key
			"ata-DISK_C":       "sdc",  // resolves, but is in no pool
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
