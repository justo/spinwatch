package capture

import (
	"maps"
	"slices"
	"strings"
)

// Pool access states, from inside the container (#249).
const (
	AccessWatched     = "watched"
	AccessPartial     = "partial"
	AccessNotAdded    = "not_added"
	AccessUnavailable = "unavailable"
)

// PoolAccess is how much of one pool the container was given.
type PoolAccess struct {
	Pool      string          `json:"pool"`
	Status    string          `json:"status"`
	Unwatched []DatasetAccess `json:"unwatched"`
}

// DatasetAccess is a host dataset the container cannot reach. Grantable is
// false where the catalog refuses the mount, so asking the user is pointless.
type DatasetAccess struct {
	Dataset    string `json:"dataset"`
	Mountpoint string `json:"mountpoint"`
	Grantable  bool   `json:"grantable"`
}

// poolAccess compares the host's mountpoint → dataset table with the
// container's own. A missing dataset must be found here rather than from a
// failed mark: its mountpoint exists as an empty directory on the parent, so
// the mark succeeds and silently watches the parent instead.
func poolAccess(host, own map[string]string) []PoolAccess {
	byPool := map[string]*PoolAccess{}
	reached := map[string]int{}
	missingGrantable := map[string]int{}
	for _, mountpoint := range slices.Sorted(maps.Keys(host)) {
		dataset := host[mountpoint]
		pool, _, _ := strings.Cut(dataset, "/")
		access := byPool[pool]
		if access == nil {
			access = &PoolAccess{Pool: pool, Unwatched: []DatasetAccess{}}
			byPool[pool] = access
		}
		grantable := isGrantable(mountpoint)
		if own[mountpoint] == dataset {
			// /mnt itself is a boot-pool dataset, reached under the compose's
			// /mnt bind, and must not make the boot pool read as watched.
			if grantable {
				reached[pool]++
			}
			continue
		}
		if grantable {
			missingGrantable[pool]++
		}
		access.Unwatched = append(access.Unwatched, DatasetAccess{Dataset: dataset, Mountpoint: mountpoint, Grantable: grantable})
	}

	out := make([]PoolAccess, 0, len(byPool))
	for _, pool := range slices.Sorted(maps.Keys(byPool)) {
		access := byPool[pool]
		switch {
		case missingGrantable[pool] == 0 && reached[pool] > 0:
			access.Status = AccessWatched
		case missingGrantable[pool] == 0:
			access.Status = AccessUnavailable
		case reached[pool] == 0:
			access.Status = AccessNotAdded
		default:
			access.Status = AccessPartial
		}
		out = append(out, *access)
	}
	return out
}

// isGrantable mirrors truenas/apps' host_path validation: only paths beneath
// /mnt can be mounted, and /mnt/.ix-apps is refused outright.
func isGrantable(mountpoint string) bool {
	if !strings.HasPrefix(mountpoint, "/mnt/") {
		return false
	}
	return mountpoint != "/mnt/.ix-apps" && !strings.HasPrefix(mountpoint, "/mnt/.ix-apps/")
}
