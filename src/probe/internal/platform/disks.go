package platform

import (
	"context"
	"errors"
)

// Disk is the part of disk.query this probe reads. Pool membership without the
// raw block-device probing blkid needed for the same answer (#231).
type Disk struct {
	// The kernel name (`sda`), not a path: callers add the /dev/ prefix.
	DevName string `json:"devname"`
	// Null for a disk in no pool, and for every disk without `extra.pools`.
	Pool *string `json:"pool"`
	// Populated for pool members whether or not the extra was asked for, so a
	// null Pool beside a set guid means the extra was missing, not that the
	// disk is free.
	ZFSGuid *string `json:"zfs_guid"`
	// The HDD Standby setting as configured in TrueNAS: "ALWAYS ON" or a
	// minute count. Intent, not what the drive does (#291).
	HDDStandby string `json:"hddstandby"`
	// "DISABLED" or an APM level as a string (#226).
	AdvPowerMgmt string `json:"advpowermgmt"`
}

// PowerConfig is a disk's configured power settings, verbatim from disk.query.
type PowerConfig struct {
	HDDStandby   string
	AdvPowerMgmt string
}

// Disks returns middleware's disk table.
//
// `extra.pools` is not optional: without it `pool` is null on every row,
// including demonstrable members, because middleware only builds the guid→pool
// map when asked. It walks every pool's topology to do so, which is why the
// caller caches rather than calling this per tick.
func (s *Supervisor) Disks(ctx context.Context) ([]Disk, error) {
	var disks []Disk
	options := map[string]any{"extra": map[string]any{"pools": true}}
	if err := s.Call(ctx, "disk.query", &disks, []any{}, options); err != nil {
		return nil, err
	}
	return disks, nil
}

// ErrPoolsExtraIgnored means disk.query answered without resolving pools. Read
// as membership it would be a NAS with no pools, so it is a failed refresh.
var ErrPoolsExtraIgnored = errors.New("disk.query returned ZFS members but no pools — extra.pools was not honored")

// PoolsByDevice maps /dev/<name> → pool name, for members only. disk.query
// returns every block device middleware knows about — disks in no pool, and on
// some hosts a floppy that does not exist — so the filter is the point.
func PoolsByDevice(disks []Disk) (map[string]string, error) {
	pools := make(map[string]string, len(disks))
	sawMember := false
	for _, disk := range disks {
		if disk.ZFSGuid != nil && *disk.ZFSGuid != "" {
			sawMember = true
		}
		if disk.DevName == "" || disk.Pool == nil || *disk.Pool == "" {
			continue
		}
		pools["/dev/"+disk.DevName] = *disk.Pool
	}
	// The boot pool is always imported, so an honored extra names at least one.
	if sawMember && len(pools) == 0 {
		return nil, ErrPoolsExtraIgnored
	}
	return pools, nil
}

// PowerByDevice maps /dev/<name> → configured power settings, for every disk
// middleware reports either for.
func PowerByDevice(disks []Disk) map[string]PowerConfig {
	power := make(map[string]PowerConfig, len(disks))
	for _, disk := range disks {
		if disk.DevName != "" && (disk.HDDStandby != "" || disk.AdvPowerMgmt != "") {
			power["/dev/"+disk.DevName] = PowerConfig{HDDStandby: disk.HDDStandby, AdvPowerMgmt: disk.AdvPowerMgmt}
		}
	}
	return power
}
