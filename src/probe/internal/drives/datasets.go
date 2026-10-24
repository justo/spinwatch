package drives

import (
	"log/slog"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

// hostMountinfo is the table `zfs mount` itself lists, read without nsenter:
// pid:host makes PID 1 the host's init (#234).
const hostMountinfo = "/proc/1/mountinfo"

// DiscoverDatasets returns the live mountpoint → dataset table for the given
// pools (device → pool, from discovery), from the host's mount table. A dataset that
// is not mounted is absent, and of two mounted at one path only the one on top
// is listed. Its keys are the watch paths, and the table is served on GET /info.
func DiscoverDatasets(pools map[string]string) map[string]string {
	if len(pools) == 0 {
		slog.Warn("no ZFS member devices found — watch paths will be empty")
		return nil
	}
	monitored := make(map[string]bool)
	for _, pool := range pools {
		monitored[pool] = true
	}

	mounts, err := mounttable.Read(hostMountinfo)
	if err != nil {
		slog.Warn("host mount table unreadable — watch path discovery unavailable", "err", err)
		return nil
	}

	table := datasetsFromMounts(mounts, monitored)
	slog.Debug("discovered datasets", "count", len(table))
	return table
}

// Snapshots are excluded as `zfs mount` excludes them: an automounted
// `.zfs/snapshot/<name>` is a zfs mount whose source carries an '@'.
func datasetsFromMounts(mounts []mounttable.Mount, monitored map[string]bool) map[string]string {
	table := make(map[string]string)
	for mountpoint, dataset := range mounttable.Visible(mounts, "zfs") {
		pool, _, _ := strings.Cut(dataset, "/")
		if monitored[pool] && !strings.Contains(dataset, "@") {
			table[mountpoint] = dataset
		}
	}
	return table
}
