package drives

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func capture(t *testing.T, parts ...string) []byte {
	t.Helper()
	body, err := os.ReadFile(filepath.Join(append([]string{"..", "..", "test", "hostsim", "testdata"}, parts...)...))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return body
}

// The claim #277 carried: a ZFS member is TYPE=zfs_member with LABEL=<pool> on
// the partition.
func TestParseBlkidOutput_Captured(t *testing.T) {
	poolByDevice, deviceByAlias := parseBlkidOutput(capture(t, "blkid", "export.txt"))

	// Keys are whole disks: the partition is folded into its parent, which is
	// the granularity a drive record exists at.
	for disk, pool := range map[string]string{
		"/dev/sda": "pool1", // raidz2 member
		"/dev/sde": "pool1", // log — labelled like any member
		"/dev/sdi": "pool2",
		"/dev/vda": "boot-pool", // and the EFI partition beside it did not overwrite it
	} {
		if got := poolByDevice[disk]; got != pool {
			t.Errorf("poolByDevice[%q] = %q, want %q", disk, got, pool)
		}
	}

	// Cache and spare partitions carry no LABEL, so they resolve to no pool at
	// all. That absence is load-bearing: it is what keeps an L2ARC device out
	// of pool_memberships, and so out of core's vdev join.
	for _, disk := range []string{"/dev/sdh", "/dev/sdf"} {
		if pool, found := poolByDevice[disk]; found {
			t.Errorf("poolByDevice[%q] = %q, want absent — cache and spare are unlabelled", disk, pool)
		}
	}

	// PARTUUID aliasing (#287): zpool names a departed member by the UUID, and
	// this is the only table that can map it back.
	const sda1 = "/dev/disk/by-partuuid/d3be3a53-95c4-4005-b41e-85baca541bb2"
	if got := deviceByAlias[sda1]; got != "/dev/sda" {
		t.Errorf("deviceByAlias[sda1 PARTUUID] = %q, want /dev/sda", got)
	}
}

// JSON, so a key we have wrong decodes to the zero value and the probe runs
// with no watch paths and no error. #277's quietest failure.
func TestZfsMountOutput_Captured(t *testing.T) {
	var mounted zfsMountOutput
	if err := json.Unmarshal(capture(t, "zfs", "mount-j.json"), &mounted); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if mounted.OutputVersion.Command != "zfs mount" || mounted.OutputVersion.VersionMajor != 0 {
		t.Errorf("output_version = %+v", mounted.OutputVersion)
	}
	if len(mounted.Datasets) == 0 {
		t.Fatal("no datasets decoded — a renamed key reads exactly like this")
	}
	pool1, found := mounted.Datasets["pool1"]
	if !found || pool1.Mountpoint != "/mnt/pool1" || pool1.Filesystem != "pool1" {
		t.Fatalf("datasets[pool1] = %+v, found = %v", pool1, found)
	}

	got := datasetsFromMount(mounted, map[string]bool{"pool1": true, "pool2": true})
	for mountpoint, dataset := range map[string]string{
		"/mnt/pool1":           "pool1",
		"/mnt/.ix-apps":        "pool1/ix-apps",
		"/mnt/.ix-apps/docker": "pool1/ix-apps/docker",
		"/var/db/system":       "pool1/.system",
	} {
		if got[mountpoint] != dataset {
			t.Errorf("datasets[%q] = %q, want %q", mountpoint, got[mountpoint], dataset)
		}
	}
	// boot-pool is not monitored, so its datasets must not become watch paths.
	if dataset, found := got["/"]; found {
		t.Errorf(`datasets["/"] = %q, want absent — boot-pool is not a monitored pool`, dataset)
	}
}
