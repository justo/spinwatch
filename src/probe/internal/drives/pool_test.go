package drives

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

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

// `zfs mount` leaves out automounted snapshots, so the dataset table must too.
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

// The case list is shared with core's twin (vdevState.ts), so the two cannot
// drift apart unseen. A captured case must still appear in its capture.
func TestParentDevice(t *testing.T) {
	body, err := os.ReadFile("parent-device-cases.json")
	if err != nil {
		t.Fatalf("read cases: %v", err)
	}
	var fixture struct {
		Cases []struct {
			Device  string `json:"device"`
			Parent  string `json:"parent"`
			Capture string `json:"capture"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(body, &fixture); err != nil {
		t.Fatalf("decode cases: %v", err)
	}
	if len(fixture.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, tc := range fixture.Cases {
		t.Run(tc.Device, func(t *testing.T) {
			if got := ParentDevice(tc.Device); got != tc.Parent {
				t.Errorf("ParentDevice(%q) = %q, want %q", tc.Device, got, tc.Parent)
			}
			if tc.Capture == "" {
				return
			}
			capture, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", tc.Capture))
			if err != nil {
				t.Fatalf("read capture: %v", err)
			}
			if !regexp.MustCompile(`(?m)^\s+` + regexp.QuoteMeta(tc.Device) + `\s+[A-Z]+\s`).Match(capture) {
				t.Errorf("%s has no leaf line for %s", tc.Capture, tc.Device)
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

func TestDatasetTableCachesAndKeepsLastGood(t *testing.T) {
	now := time.Unix(1000, 0)
	pools := map[string]string{}
	var reads int
	var fail bool
	d := NewDatasetTable(func() map[string]string { return pools }, nil)
	d.now = func() time.Time { return now }
	d.read = func(map[string]string) (map[string]string, error) {
		reads++
		if fail {
			return nil, errors.New("unreadable")
		}
		return map[string]string{"/mnt/tank": fmt.Sprintf("tank%d", reads)}, nil
	}

	if got := d.Table(); got != nil || reads != 0 {
		t.Fatalf("no pools: table = %v after %d reads, want nil and no read", got, reads)
	}
	pools["/dev/sda"] = "tank"
	if got := d.Table(); got["/mnt/tank"] != "tank1" {
		t.Fatalf("first read = %v", got)
	}
	now = now.Add(DatasetTableTTL - time.Second)
	if got := d.Table(); got["/mnt/tank"] != "tank1" || reads != 1 {
		t.Fatalf("within TTL: table = %v after %d reads, want the cached one", got, reads)
	}
	now = now.Add(2 * time.Second)
	fail = true
	if got := d.Table(); got["/mnt/tank"] != "tank1" || reads != 2 {
		t.Fatalf("failed refresh: table = %v after %d reads, want the last good one", got, reads)
	}
	now = now.Add(DatasetTableTTL)
	fail = false
	if got := d.Table(); got["/mnt/tank"] != "tank3" {
		t.Fatalf("refresh after TTL = %v", got)
	}
}

func TestDatasetTableRereadsWhenThePoolSetChanges(t *testing.T) {
	now := time.Unix(1000, 0)
	pools := map[string]string{"/dev/sda": "tank"}
	var reads int
	d := NewDatasetTable(func() map[string]string { return pools }, nil)
	d.now = func() time.Time { return now }
	d.read = func(p map[string]string) (map[string]string, error) {
		reads++
		table := map[string]string{}
		for _, pool := range p {
			table["/mnt/"+pool] = pool
		}
		return table, nil
	}
	d.Table()
	pools["/dev/sdb"] = "tank"
	if d.Table(); reads != 1 {
		t.Fatalf("a new member of a known pool read the table again (%d reads)", reads)
	}
	pools["/dev/sdc"] = "pool2"
	if got := d.Table(); got["/mnt/pool2"] != "pool2" || reads != 2 {
		t.Fatalf("after an import: table = %v after %d reads, want pool2 read at once", got, reads)
	}
	pools = map[string]string{}
	if got := d.Table(); got != nil {
		t.Fatalf("after every pool left: table = %v, want nil", got)
	}
}

func TestDatasetTableRetriesAFailedReadAfterAPoolSetChange(t *testing.T) {
	now := time.Unix(1000, 0)
	pools := map[string]string{"/dev/sda": "tank"}
	fail := false
	var reads int
	d := NewDatasetTable(func() map[string]string { return pools }, nil)
	d.now = func() time.Time { return now }
	d.read = func(p map[string]string) (map[string]string, error) {
		reads++
		if fail {
			return nil, errors.New("unreadable")
		}
		table := map[string]string{}
		for _, pool := range p {
			table["/mnt/"+pool] = pool
		}
		return table, nil
	}
	d.Table()
	pools["/dev/sdb"] = "pool2"
	fail = true
	if got := d.Table(); got["/mnt/tank"] != "tank" || got["/mnt/pool2"] != "" {
		t.Fatalf("failed read after an import = %v, want the last good table", got)
	}
	fail = false
	if got := d.Table(); got["/mnt/pool2"] != "pool2" || reads != 3 {
		t.Fatalf("next call = %v after %d reads, want an immediate retry for the new pool set", got, reads)
	}
}
