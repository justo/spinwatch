package main

import (
	"errors"
	"log/slog"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
)

// poolLayout is the pool topology as it stood at startup. It is discovered
// exactly once: blkid raw-probes every block device (~MBs of block reads per
// run), so it must never sit on a poll path. Pool changes while the probe runs
// are unsupported — stale state fails naturally through smartctl errors and
// dead watch paths, and the fix is an app restart.
type poolLayout struct {
	pools     map[string]string // device path → pool name
	aliases   map[string]string // /dev/disk/by-partuuid/… → whole disk (#287)
	datasets  map[string]string // mountpoint → dataset
	poolNames []string
}

// discoverPools appends a monitored_devices check to report when there is
// nothing to watch. It returns a zero layout without touching a disk if
// preflight already failed.
func discoverPools(report *preflight.Report, allowlist []string, log *slog.Logger) poolLayout {
	if !report.OK {
		return poolLayout{}
	}

	pools, aliases, err := drives.DiscoverPools()
	if err != nil {
		// blkid could not be run at all. That is not "no pools found", and
		// saying so would send the operator to check their ZFS import when the
		// real fault is the container profile or the host image.
		log.Error(hostFaultMessage(err), "err", err)
	}
	if len(pools) == 0 && len(allowlist) == 0 {
		report.Add(preflight.NoMonitoredDevicesCheck(err != nil))
		return poolLayout{}
	}

	// Map stable device names (/dev/disk/by-id/…) onto the kernel names blkid
	// reports, so an allowlisted drive still carries its pool.
	drives.ResolveAllowlistPools(pools, allowlist)
	layout := poolLayout{
		pools:     pools,
		aliases:   aliases,
		datasets:  drives.DiscoverDatasets(pools),
		poolNames: drives.PoolNames(pools),
	}
	log.Info("pool discovery complete (startup only)", "pools", layout.poolNames,
		"member_devices", len(layout.pools), "datasets", len(layout.datasets))
	return layout
}

// hostFaultMessage turns a failed host command into an operator-facing
// diagnosis. The two deployment faults have opposite remediations, and neither
// is "your pools aren't imported" — which is what an unclassified discovery
// failure looks like when it is only ever reported as an empty result.
func hostFaultMessage(err error) string {
	switch {
	case errors.Is(err, hostcmd.ErrHostNamespace):
		return "cannot enter the host mount namespace — the probe needs pid:host and CAP_SYS_ADMIN " +
			"(see infra/docker-compose.yml); every host command will fail until that is fixed"
	case errors.Is(err, hostcmd.ErrHostBinaryNotFound):
		return "a host binary the probe depends on is missing — the host must provide " +
			"blkid, zfs, zpool, hdparm and journalctl (only smartctl ships in the image)"
	default:
		return "pool discovery failed"
	}
}
