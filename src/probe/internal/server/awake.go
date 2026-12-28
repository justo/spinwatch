package server

import (
	"context"
	"slices"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/attachments"
	"github.com/justo/spinwatch/src/probe/internal/drives"
)

const (
	// Core asks for /drives and /zfs/atime in the same tick; a drive read awake
	// longer ago than this may have fallen asleep since.
	awakeReadingMaxAge = 10 * time.Second
	// A sweep outlasts one tick, so it may run on to the next poll (30s by default) or
	// past one that failed. TrueNAS's shortest HDD Standby is 5 minutes.
	sweepReadingMaxAge = time.Minute
	// The scan sampler keeps zpool status cached, so a longer wait means it is hanging.
	poolAwakeBudget = time.Second
)

// PoolAwake reports whether /drives has just read every hard drive ZFS reads in pool
// as awake. One it could not read, or never polls (scsi, a pool switched off), is not.
func (s *Server) PoolAwake(pool string) bool { return s.poolAwake(pool, awakeReadingMaxAge) }

// EveryPoolAwake is PoolAwake for all pools at once, for a middleware call that reads
// every imported pool. No pools means discovery is pending, so it is false. The boot
// pool is left out: TrueNAS keeps it busy, and a VM's virtual boot disk is never readable.
func (s *Server) EveryPoolAwake() bool {
	// A stale list may lack a pool imported since. Asked before the list is read, so
	// a refresh in between can only make the list newer.
	if s.discoveryFn != nil && s.discoveryFn().Stale {
		return false
	}
	pools := s.poolNamesFn()
	asleep := func(pool string) bool {
		return !attachments.BootPool(pool) && !s.poolAwake(pool, sweepReadingMaxAge)
	}
	return len(pools) > 0 && !slices.ContainsFunc(pools, asleep)
}

func (s *Server) poolAwake(pool string, maxAge time.Duration) bool {
	ctx, cancel := context.WithTimeout(context.Background(), poolAwakeBudget)
	defer cancel()
	status, err := s.poolStatusFn(ctx, pool)
	if err != nil || len(status.Vdevs) == 0 {
		return false
	}
	for _, vdev := range status.Vdevs {
		if unreadVdevStates[vdev.State] || vdev.Rotational != nil && !*vdev.Rotational {
			continue
		}
		last := s.ata.Last(drives.ParentDevice(vdev.Device))
		if !last.Awake || time.Since(last.CheckedAt) > maxAge {
			return false
		}
	}
	return true
}

// ZFS sends a leaf in these states no reads (vdev_is_dead, vdev.c), so an offlined
// drive left in standby does not hold its pool's answer back.
var unreadVdevStates = map[string]bool{"OFFLINE": true, "REMOVED": true, "UNAVAIL": true, "FAULTED": true}
