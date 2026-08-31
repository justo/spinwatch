package zfs

import (
	"fmt"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// statusFn is injectable so the sensor can be tested without a live pool.
type statusFn func(pool string) (string, error)

func zpoolStatus(pool string) (string, error) {
	out, err := hostcmd.ZpoolStatus(pool)
	return string(out), err
}

// PoolHealth returns the pool's health as zpool reports it (ONLINE, DEGRADED,
// FAULTED, OFFLINE, UNAVAIL, REMOVED).
func PoolHealth(pool string) (string, error) {
	out, err := zpoolStatus(pool)
	if err != nil {
		return "", err
	}
	health, found := parsePoolHealth(out)
	if !found {
		return "", fmt.Errorf("no state line in zpool status output for pool %q", pool)
	}
	return health, nil
}

// PoolStatusFor supersedes PoolHealth, which returned only the `state:` line
// and so could report that a pool was degraded without saying which drive
// caused it — and reported nothing at all for a pool rebuilding after a fault,
// since that reads ONLINE (#209).
func PoolStatusFor(pool string) (PoolStatus, error) {
	out, err := zpoolStatus(pool)
	if err != nil {
		return PoolStatus{}, err
	}
	status, found := parsePoolStatus(pool, out)
	if !found {
		return PoolStatus{}, fmt.Errorf("no state line in zpool status output for pool %q", pool)
	}
	return status, nil
}
