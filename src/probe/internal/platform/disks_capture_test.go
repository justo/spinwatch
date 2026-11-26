package platform

import (
	"encoding/json"
	"errors"
	"testing"
	"time"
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

	pools, err := PoolsByDevice(disks)
	if err != nil {
		t.Fatalf("PoolsByDevice: %v", err)
	}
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

// An NVMe row is named by its namespace, never its controller, so ParentDevice's
// namespace output is the key a vdev joins on (#277). TrueNAS lists the SD card
// but would not build a pool on it.
func TestPoolsByDevice_CapturedNVMe(t *testing.T) {
	var disks []Disk
	if err := json.Unmarshal(midcltCapture(t, "disk-query-pools-nvme.json"), &disks); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	pools, err := PoolsByDevice(disks)
	if err != nil {
		t.Fatalf("PoolsByDevice: %v", err)
	}
	for device, pool := range map[string]string{
		"/dev/nvme0n1": "pool4", "/dev/nvme1n1": "pool4",
		"/dev/nvme0n2": "pool6", "/dev/nvme1n2": "pool6",
	} {
		if pools[device] != pool {
			t.Errorf("pools[%q] = %q, want %q", device, pools[device], pool)
		}
	}
	for _, device := range []string{"/dev/nvme0", "/dev/mmcblk0"} {
		if pool, found := pools[device]; found {
			t.Errorf("pools[%q] = %q, want absent", device, pool)
		}
	}
}

// Without `extra.pools` every row comes back with a null pool, including
// members whose zfs_guid is set. Taken as an answer that is a NAS with no pools,
// so it has to be an error the caller can keep its last good layout through.
func TestPoolsByDevice_ExtraIgnoredIsAnError(t *testing.T) {
	var disks []Disk
	if err := json.Unmarshal(midcltCapture(t, "disk-query-pools.json"), &disks); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	for i := range disks {
		disks[i].Pool = nil
	}
	if pools, err := PoolsByDevice(disks); !errors.Is(err, ErrPoolsExtraIgnored) {
		t.Errorf("PoolsByDevice = %v, %v; want ErrPoolsExtraIgnored", pools, err)
	}
}

// A guid on a disk whose pool is not imported is legitimate — an exported pool's
// members keep their labels — so only "no pool at all" is the missing extra.
func TestPoolsByDevice_ExportedMemberBesideImportedPool(t *testing.T) {
	guid, boot := "12345", "boot-pool"
	disks := []Disk{
		{DevName: "vda", Pool: &boot},
		{DevName: "sda", ZFSGuid: &guid},
	}
	pools, err := PoolsByDevice(disks)
	if err != nil {
		t.Fatalf("PoolsByDevice: %v", err)
	}
	if len(pools) != 1 || pools["/dev/vda"] != "boot-pool" {
		t.Errorf("pools = %v, want only the boot pool member", pools)
	}
}

// A fresh disk reads "ALWAYS ON", the middleware default; every row on the rig
// carries it, members and free disks alike.
func TestHDDStandbyByDevice_Captured(t *testing.T) {
	var disks []Disk
	if err := json.Unmarshal(midcltCapture(t, "disk-query-pools.json"), &disks); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	standby := HDDStandbyByDevice(disks)
	for _, device := range []string{"/dev/sda", "/dev/sdi", "/dev/sdk"} {
		if standby[device] != "ALWAYS ON" {
			t.Errorf("standby[%q] = %q, want ALWAYS ON", device, standby[device])
		}
	}
	if _, unprefixed := standby["sda"]; unprefixed {
		t.Error("standby is keyed by bare devname, want /dev/-prefixed paths")
	}
}

// `model` is null on the boot disk and the phantom floppy, which must decode
// rather than fail the whole table — and with it discovery.
func TestIdentityByDevice_Captured(t *testing.T) {
	var disks []Disk
	if err := json.Unmarshal(midcltCapture(t, "disk-query-pools.json"), &disks); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	identity := IdentityByDevice(disks)
	if got := identity["/dev/sda"]; got.Serial != "VDEV0001" || got.Model != "QEMU_HARDDISK" {
		t.Errorf("identity[/dev/sda] = %+v, want VDEV0001 / QEMU_HARDDISK", got)
	}
	for _, device := range []string{"/dev/vda", "/dev/fd0"} {
		if got, found := identity[device]; found {
			t.Errorf("identity[%q] = %+v, want absent — empty serial and null model", device, got)
		}
	}
}

// After `disk.update {"hddstandby": "30"}` on sdi: the minutes arrive as a
// string. Typed as a number, this decode would fail and take discovery with it.
func TestHDDStandbyByDevice_SetValueIsAString(t *testing.T) {
	var disks []Disk
	if err := json.Unmarshal(midcltCapture(t, "disk-query-hddstandby.json"), &disks); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	standby := HDDStandbyByDevice(disks)
	if standby["/dev/sdi"] != "30" {
		t.Errorf("standby[/dev/sdi] = %q, want 30", standby["/dev/sdi"])
	}
	if standby["/dev/sdj"] != "ALWAYS ON" {
		t.Errorf("standby[/dev/sdj] = %q, want ALWAYS ON", standby["/dev/sdj"])
	}
	if got := StandbyTimer(standby["/dev/sdi"]); got != 30*time.Minute {
		t.Errorf("StandbyTimer(%q) = %v, want 30m", standby["/dev/sdi"], got)
	}
	if got := StandbyTimer(standby["/dev/sdj"]); got != 0 {
		t.Errorf("StandbyTimer(%q) = %v, want 0", standby["/dev/sdj"], got)
	}
}

func TestStandbyTimer_NoTimerUnlessAPositiveMinuteCount(t *testing.T) {
	for _, setting := range []string{"", "ALWAYS ON", "0", "-5", "30m", "1.5"} {
		if got := StandbyTimer(setting); got != 0 {
			t.Errorf("StandbyTimer(%q) = %v, want 0", setting, got)
		}
	}
}

func TestAdvPowerMgmtByDevice_Captured(t *testing.T) {
	var disks []Disk
	if err := json.Unmarshal(midcltCapture(t, "disk-query-hddstandby.json"), &disks); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if got := AdvPowerMgmtByDevice(disks)["/dev/sdi"]; got != "DISABLED" {
		t.Errorf("apm[/dev/sdi] = %q, want DISABLED", got)
	}
}

// Only "DISABLED" is captured, so a set level must decode as either shape
// rather than fail the table.
func TestAdvPowerMgmt_LevelDecodesAsStringOrNumber(t *testing.T) {
	for _, raw := range []string{`"127"`, `127`, `null`} {
		var disks []Disk
		if err := json.Unmarshal([]byte(`[{"devname":"sda","advpowermgmt":`+raw+`}]`), &disks); err != nil {
			t.Fatalf("%s: unmarshal: %v", raw, err)
		}
		want := "127"
		if raw == "null" {
			want = ""
		}
		if got := AdvPowerMgmtByDevice(disks)["/dev/sda"]; got != want {
			t.Errorf("%s: apm = %q, want %q", raw, got, want)
		}
	}
}
