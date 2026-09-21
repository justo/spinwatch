package platform

import (
	"encoding/json"
	"testing"
)

// disk.query on the rig (#271): 16 rows for 14 vdev files, a boot disk and a
// floppy that does not exist.
func TestPoolsByDevice_Captured(t *testing.T) {
	var disks []Disk
	if err := json.Unmarshal(midcltCapture(t, "disk-query-pools.json"), &disks); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(disks) != 16 {
		t.Fatalf("got %d disks, want 16", len(disks))
	}

	pools := PoolsByDevice(disks)
	for device, pool := range map[string]string{
		"/dev/sda": "pool1",
		"/dev/sdi": "pool2",
		"/dev/vda": "boot-pool",
	} {
		if pools[device] != pool {
			t.Errorf("pools[%q] = %q, want %q", device, pools[device], pool)
		}
	}
	// `devname` is a bare kernel name, so a caller that forgets the prefix
	// gets keys no other part of the probe can match.
	if _, unprefixed := pools["sda"]; unprefixed {
		t.Error("pools is keyed by bare devname, want /dev/-prefixed paths")
	}
	// The four scratch disks are in no pool, and fd0 is not a disk at all.
	if len(pools) != 11 {
		t.Errorf("got %d members, want 11 — free disks and the phantom floppy must be filtered", len(pools))
	}
	for _, device := range []string{"/dev/fd0", "/dev/sdk"} {
		if pool, found := pools[device]; found {
			t.Errorf("pools[%q] = %q, want absent", device, pool)
		}
	}
}

// Without `extra.pools` every row comes back with a null pool, including
// members whose zfs_guid is set — the failure mode that makes this look like a
// NAS with no pools.
func TestPoolsByDevice_NullPoolIsNotMembership(t *testing.T) {
	guid := "12345"
	disks := []Disk{{DevName: "sda", Pool: nil, ZFSGuid: &guid}}
	if pools := PoolsByDevice(disks); len(pools) != 0 {
		t.Errorf("pools = %v, want empty", pools)
	}
}
