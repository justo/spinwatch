package drives

import (
	"encoding/json"
	"log/slog"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// UNVALIDATED(#277): these key names are from the zfs(8) man page, not from a
// real `zfs mount -j`. A renamed key does not fail to unmarshal — it decodes to
// the zero value, so the probe would run with no watch paths and no error.
type zfsMountOutput struct {
	OutputVersion zfsMountVersion       `json:"output_version"`
	Datasets      map[string]zfsDataset `json:"datasets"`
}

type zfsMountVersion struct {
	Command      string `json:"command"`
	VersionMajor int    `json:"vers_major"`
	VersionMinor int    `json:"vers_minor"`
}

type zfsDataset struct {
	Mountpoint string `json:"mountpoint"`
	Filesystem string `json:"filesystem"`
}

// DiscoverDatasets returns the live mountpoint → dataset table for the given
// pools (a DiscoverPools result). Unlike `zfs list`, `zfs mount -j` reflects
// live mount state, so a dataset that is configured with a mountpoint but not
// currently mounted — two datasets sharing a mountpoint after a pool migration,
// say — is correctly excluded.
//
// This is the single discovery source for event capture: the watch paths are
// its keys, and the table is exposed on GET /health so the web service can map
// an event path back to its dataset by longest-prefix match.
func DiscoverDatasets(pools map[string]string) map[string]string {
	if len(pools) == 0 {
		slog.Warn("no ZFS member devices found — watch paths will be empty")
		return nil
	}
	monitored := make(map[string]bool)
	for _, pool := range pools {
		monitored[pool] = true
	}

	out, err := hostcmd.ZfsMount()
	if err != nil {
		slog.Warn("zfs mount failed — watch path discovery unavailable", "err", err)
		return nil
	}
	if len(out) == 0 {
		return nil
	}

	var mounted zfsMountOutput
	if err := json.Unmarshal(out, &mounted); err != nil {
		slog.Warn("zfs mount output unparseable", "err", err)
		return nil
	}

	table := datasetsFromMount(mounted, monitored)
	slog.Debug("discovered datasets", "count", len(table))
	return table
}

// datasetsFromMount is split out so the filtering is testable without exec.
func datasetsFromMount(mounted zfsMountOutput, monitored map[string]bool) map[string]string {
	table := make(map[string]string)
	for dataset, info := range mounted.Datasets {
		pool, _, _ := strings.Cut(dataset, "/")
		if monitored[pool] && info.Mountpoint != "" {
			table[info.Mountpoint] = dataset
		}
	}
	return table
}
