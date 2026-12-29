package platform

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"time"
)

// Disk is the part of disk.query this probe reads: pool membership with no
// block-device probing (#231).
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
	// Configured APM level: "DISABLED" or a level. Intent, like HDDStandby (#20).
	AdvPowerMgmt looseString `json:"advpowermgmt"`
	// Middleware's own identity read, which never touches the drive. `model`
	// arrives null for some disks; a null leaves the string empty.
	Serial string `json:"serial"`
	Model  string `json:"model"`
	// Middleware's key for the physical disk, which disk.update takes.
	Identifier   string `json:"identifier"`
	Size         *int64 `json:"size"`
	Description  string `json:"description"`
	TransferMode string `json:"transfermode"`
	RotationRate *int   `json:"rotationrate"`
}

// DiskIdentity is what disk.query knows about a drive without asking it.
type DiskIdentity struct {
	Model  string
	Serial string
}

// IdentityByDevice maps /dev/<name> → model and serial, for every disk with
// either: the fallback for a drive smartctl cannot or may not identify (#356).
func IdentityByDevice(disks []Disk) map[string]DiskIdentity {
	identity := make(map[string]DiskIdentity, len(disks))
	for _, disk := range disks {
		if disk.DevName != "" && (disk.Serial != "" || disk.Model != "") {
			identity["/dev/"+disk.DevName] = DiskIdentity{Model: disk.Model, Serial: disk.Serial}
		}
	}
	return identity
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
var ErrPoolsExtraIgnored = errors.New("disk.query returned ZFS members but no pools; extra.pools was not honored")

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

// HDDStandbyByDevice maps /dev/<name> → configured HDD Standby, for every disk
// middleware reports one for.
func HDDStandbyByDevice(disks []Disk) map[string]string {
	return byDevice(disks, func(d Disk) string { return d.HDDStandby })
}

// StandbyTimer reads an HDD Standby setting as a duration: 0 for ALWAYS ON, an
// empty setting, or anything that is not a positive minute count.
func StandbyTimer(setting string) time.Duration {
	minutes, err := strconv.Atoi(setting)
	if err != nil || minutes <= 0 {
		return 0
	}
	return time.Duration(minutes) * time.Minute
}

// AdvPowerMgmtByDevice maps /dev/<name> → configured APM level.
func AdvPowerMgmtByDevice(disks []Disk) map[string]string {
	return byDevice(disks, func(d Disk) string { return string(d.AdvPowerMgmt) })
}

func byDevice(disks []Disk, value func(Disk) string) map[string]string {
	out := make(map[string]string, len(disks))
	for _, disk := range disks {
		if v := value(disk); disk.DevName != "" && v != "" {
			out["/dev/"+disk.DevName] = v
		}
	}
	return out
}

// looseString accepts a JSON string or number. Only "DISABLED" has been
// captured for advpowermgmt, and a level arriving as a number must not fail
// the whole disk.query decode — and with it discovery.
type looseString string

func (s *looseString) UnmarshalJSON(data []byte) error {
	if bytes.Equal(data, []byte("null")) {
		*s = ""
		return nil
	}
	var str string
	if err := json.Unmarshal(data, &str); err == nil {
		*s = looseString(str)
		return nil
	}
	var n json.Number
	if err := json.Unmarshal(data, &n); err != nil {
		return err
	}
	*s = looseString(n)
	return nil
}
