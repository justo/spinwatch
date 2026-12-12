package drives

import (
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

// hostMountinfo is the table `zfs mount` itself lists, read without nsenter:
// pid:host makes PID 1 the host's init (#234).
const hostMountinfo = "/proc/1/mountinfo"

// DiscoverDatasets returns the live mountpoint → dataset table for the given
// pools (device → pool, from discovery), from the host's mount table. A dataset that
// is not mounted is absent, and of two mounted at one path only the one on top
// is listed. No pools is an empty table, not an error.
func DiscoverDatasets(pools map[string]string) (map[string]string, error) {
	if len(pools) == 0 {
		return nil, nil
	}
	monitored := make(map[string]bool)
	for _, pool := range pools {
		monitored[pool] = true
	}

	mounts, err := mounttable.Read(hostMountinfo)
	if err != nil {
		return nil, fmt.Errorf("read host mount table: %w", err)
	}
	return datasetsFromMounts(mounts, monitored), nil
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

// DatasetTableTTL bounds how stale the table may be for an unchanged pool set.
// Its consumers cache their own answers for minutes.
const DatasetTableTTL = 30 * time.Second

// DatasetTable serves DiscoverDatasets for the monitored pools, cached for
// DatasetTableTTL or until the pool set changes. A failed read keeps the last
// good table.
type DatasetTable struct {
	pools func() map[string]string
	read  func(map[string]string) (map[string]string, error)
	now   func() time.Time
	log   *slog.Logger

	mu     sync.Mutex
	table  map[string]string
	key    string
	readAt time.Time
}

func NewDatasetTable(pools func() map[string]string, log *slog.Logger) *DatasetTable {
	if log == nil {
		log = slog.Default()
	}
	return &DatasetTable{pools: pools, read: DiscoverDatasets, now: time.Now, log: log}
}

// Table returns a copy the caller may keep. A pool import or export reads
// afresh at once, so no consumer caches a table from before it.
func (d *DatasetTable) Table() map[string]string {
	d.mu.Lock()
	defer d.mu.Unlock()
	now := d.now()
	pools := d.pools()
	key := poolSetKey(pools)
	if key == d.key && !d.readAt.IsZero() && now.Sub(d.readAt) < DatasetTableTTL {
		return maps.Clone(d.table)
	}
	if len(pools) == 0 {
		d.table, d.key, d.readAt = nil, "", time.Time{}
		return nil
	}
	table, err := d.read(pools)
	if err != nil {
		// A changed pool set keeps the old key, so the next call retries rather than caching the old table under it.
		if key == d.key {
			d.readAt = now
		}
		d.log.Warn("host mount table unreadable; serving the last dataset table", "err", err)
		return maps.Clone(d.table)
	}
	d.table, d.key, d.readAt = table, key, now
	return maps.Clone(table)
}

func poolSetKey(pools map[string]string) string {
	names := slices.Sorted(maps.Values(pools))
	return strings.Join(slices.Compact(names), "\x00")
}
