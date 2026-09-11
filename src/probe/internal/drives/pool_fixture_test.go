package drives

import (
	"encoding/json"
	"testing"
)

// The whole-disk keying is what makes a DEVICES entry resolvable to a pool, so
// a partition-level key here would report an empty pool for every drive.
func TestParseBlkidOutput_Fixture(t *testing.T) {
	got := parseBlkidOutput(hostFixture(t, "blkid", "export.txt"))
	want := map[string]string{
		"/dev/sda":     "tank",
		"/dev/sdb":     "tank",
		"/dev/sdc":     "pool2",
		"/dev/nvme0n1": "boot-pool",
	}
	if len(got) != len(want) {
		t.Fatalf("parsed %d members, want %d: %v", len(got), len(want), got)
	}
	for device, pool := range want {
		if got[device] != pool {
			t.Errorf("%s -> %q, want %q", device, got[device], pool)
		}
	}
}

// The EFI, swap and ext4 stanzas in the fixture must contribute nothing: a
// non-zfs_member read as one puts a drive in a pool it is not in.
func TestParseBlkidOutput_IgnoresNonMembers(t *testing.T) {
	got := parseBlkidOutput(hostFixture(t, "blkid", "export.txt"))
	for _, device := range []string{"/dev/sdd", "/dev/nvme0n1p1", "/dev/nvme0n1p2"} {
		if pool, found := got[device]; found {
			t.Errorf("%s claimed pool %q", device, pool)
		}
	}
}

// This decodes the fixture through the real struct tags, which is the
// assumption under test: a renamed key yields a zero value, not an error, and
// the probe would then run with no watch paths at all.
func TestDatasetsFromMount_Fixture(t *testing.T) {
	var mounted zfsMountOutput
	if err := json.Unmarshal(hostFixture(t, "zfs-mount", "mounts.json"), &mounted); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if mounted.OutputVersion.Command != "zfs mount" {
		t.Errorf("output_version.command = %q", mounted.OutputVersion.Command)
	}
	if len(mounted.Datasets) == 0 {
		t.Fatal("datasets decoded empty — the envelope shape moved")
	}

	table := datasetsFromMount(mounted, map[string]bool{"tank": true, "pool2": true})
	want := map[string]string{
		"/mnt/tank":         "tank",
		"/mnt/tank/media":   "tank/media",
		"/mnt/tank/backups": "tank/backups",
		// The system dataset is mountpoint=legacy, and `zfs mount -j` reports
		// its real mount path out of /proc/self/mounts — which is what makes
		// the placement finding in #281 reachable at all.
		"/var/db/system":       "tank/.system",
		"/var/db/system/cores": "tank/.system/cores",
		"/mnt/.ix-apps":        "tank/ix-apps",
		"/mnt/pool2":           "pool2",
		"/mnt/pool2/archive":   "pool2/archive",
	}
	if len(table) != len(want) {
		t.Fatalf("table has %d entries, want %d: %v", len(table), len(want), table)
	}
	for mountpoint, dataset := range want {
		if table[mountpoint] != dataset {
			t.Errorf("%s -> %q, want %q", mountpoint, table[mountpoint], dataset)
		}
	}
	// boot-pool is not monitored; watching / would put the whole root
	// filesystem's churn on the event path.
	if dataset, found := table["/"]; found {
		t.Errorf("unmonitored pool leaked in: / -> %q", dataset)
	}
}
