// Package placement reports which monitored pools host data that is written
// continuously by construction — the Docker data-root, the TrueNAS system
// dataset, app configs.
//
// This is the configuration half of #130. The behavioural half (web-side)
// already names a container holding a pool busy; it can only say a pool *is*
// being kept awake, and only while the workload happens to be running. A
// placement fact says the pool *will* be kept awake, and why — the answer
// survives the app being idle, and it names the thing to move.
//
// Everything here is derived from facts the probe already holds: the
// mountpoint→dataset table from `zfs mount -j`, and the Docker daemon's own
// root directory read over the socket it already dials for container names. No
// new host command, no new privilege.
package placement

import (
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"
)

// Kind names what was found on a pool. Values are the wire contract with the
// web service's pool_appdata rule.
type Kind string

const (
	// DockerRoot is the Docker daemon's data-root: image layers, container
	// writable layers and — the part that matters here — every container's
	// stdout/stderr log, appended to continuously.
	DockerRoot Kind = "docker_root"
	// SystemDataset is TrueNAS's `<pool>/.system`, which holds middleware's
	// databases, the audit log and syslog. It is written every few seconds
	// whether or not anything else on the NAS is doing work.
	SystemDataset Kind = "system_dataset"
	// AppData is the TrueNAS apps dataset (`ix-apps`) — per-app config and
	// state, plus the Docker data-root nested inside it.
	AppData Kind = "app_data"
)

// Fact is one placement finding.
//
// Dataset and Path are what make the remedy actionable: the user has to know
// which dataset to move, and recognising the mountpoint is how they confirm
// the finding is about the pool they were thinking of.
type Fact struct {
	Kind    Kind   `json:"kind"`
	Pool    string `json:"pool"`
	Dataset string `json:"dataset"`
	Path    string `json:"path"`
}

// The live apps and system datasets are pinned to fixed, pool-independent
// mountpoints by TrueNAS middleware, so the mountpoint — not the dataset name —
// is what identifies the one the system is actually using.
//
// This matters because the names are not unique. A pool can carry an `ix-apps`
// or `.system` left behind by a migration to another pool, a replication
// target, or an imported foreign pool; matching on the name would report every
// one of them as if it were keeping that pool awake. Only one dataset can be
// mounted at each path below, and it is by construction the live one.
//
//	/mnt/.ix-apps   IX_APPS_MOUNT_PATH — https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/docker/state_utils.py#L12
//	/var/db/system  SYSDATASET_PATH    — https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/system_dataset/utils.py#L1
//
// The `.system` children (`cores`, `samba4`, …) mount *under* SYSDATASET_PATH
// rather than at it, so an exact match also collapses the hierarchy to the one
// dataset worth naming — see get_system_dataset_spec at
// https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/system_dataset/hierarchy.py#L86-L92
//
// The pre-Docker `ix-applications` (k3s) dataset is deliberately absent. It has
// no canonical mountpoint, so a live one and a post-migration leftover are
// indistinguishable — and the question is moot: `zfs mount -j` needs OpenZFS
// >= 2.3.0 (preflight.MinZFS), which no TrueNAS release predating the Docker
// apps migration ships. On any host this probe can run at all, an
// `ix-applications` dataset is a leftover.
var canonicalMounts = []struct {
	mountpoint string
	kind       Kind
}{
	{"/mnt/.ix-apps", AppData},
	{"/var/db/system", SystemDataset},
}

// Collector derives placement facts on demand, caching the result.
//
// Both inputs are cheap but not free — the mount table is copied under a lock
// on every read, and the Docker call is a socket round trip with a 2s timeout
// — while what they describe changes about as often as the user reconfigures
// their NAS. The web service polls /info every tick, so the TTL is what keeps
// that from becoming a Docker request every 30 seconds forever.
type Collector struct {
	mountTableFn func() map[string]string
	dockerRootFn func() (string, error) // nil when the Docker socket is absent
	ttl          time.Duration
	now          func() time.Time
	log          *slog.Logger

	mu       sync.Mutex
	cached   []Fact
	cachedAt time.Time
}

// DefaultTTL is how long a collected set of facts is served before recollection.
const DefaultTTL = 10 * time.Minute

// NewCollector creates a Collector. dockerRootFn may be nil, in which case
// docker_root facts are simply absent — the mount-table findings still stand
// on their own, which is why this degrades rather than failing.
func NewCollector(mountTableFn func() map[string]string, dockerRootFn func() (string, error), log *slog.Logger) *Collector {
	return &Collector{
		mountTableFn: mountTableFn,
		dockerRootFn: dockerRootFn,
		ttl:          DefaultTTL,
		now:          time.Now,
		log:          log,
	}
}

// Facts returns the current placement findings, recollecting when the cached
// set has aged past the TTL. Never nil.
func (c *Collector) Facts() []Fact {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cached == nil || c.now().Sub(c.cachedAt) >= c.ttl {
		facts, classified := c.collect()
		if classified {
			c.cached = facts
			c.cachedAt = c.now()
		} else if c.cached == nil {
			// No mount table yet — dataset discovery has not landed. "Nothing
			// known" is not a result worth holding for a TTL, so serve empty
			// and look again on the next poll.
			return []Fact{}
		}
	}
	out := make([]Fact, len(c.cached))
	copy(out, c.cached)
	return out
}

// collect derives the current findings. The second return is false when there
// was no mount table to classify — an answer the caller must not cache.
func (c *Collector) collect() (facts []Fact, classified bool) {
	var table map[string]string
	if c.mountTableFn != nil {
		table = c.mountTableFn()
	}
	if len(table) == 0 {
		return []Fact{}, false
	}

	facts = wellKnownFacts(table)

	if c.dockerRootFn != nil {
		root, err := c.dockerRootFn()
		if err != nil {
			c.log.Debug("docker data-root unavailable — placement facts limited to the mount table", "err", err)
		} else if f, ok := dockerRootFact(table, root); ok {
			facts = append(facts, f)
		}
	}
	return facts, true
}

// wellKnownFacts reports the live apps and system datasets, identified by the
// mountpoint the host has them mounted at.
//
// The table is what `zfs mount -j` returned, and that command reads
// /proc/self/mounts and reports each entry's *actual* mount path rather than
// the dataset's `mountpoint` property — see the `argc == 0` branch of
// zfs_do_mount, https://github.com/openzfs/zfs/blob/zfs-2.3.4/cmd/zfs/zfs_main.c#L7613
// Two consequences this relies on: the system dataset shows up despite being
// `mountpoint=legacy` and mounted imperatively by middleware, and an unmounted
// leftover does not show up at all.
func wellKnownFacts(table map[string]string) []Fact {
	byMount := make(map[string]string, len(table))
	for mountpoint, dataset := range table {
		byMount[cleanPath(mountpoint)] = dataset
	}

	roots := make(map[string]Fact)
	for _, cm := range canonicalMounts {
		dataset, ok := byMount[cm.mountpoint]
		if !ok {
			continue
		}
		pool, _, _ := strings.Cut(dataset, "/")
		if pool == "" {
			continue
		}
		roots[dataset] = Fact{Kind: cm.kind, Pool: pool, Dataset: dataset, Path: cm.mountpoint}
	}
	return sortedFacts(roots)
}

// sortedFacts flattens the per-dataset map into a stable order — map iteration
// would otherwise reshuffle /info's payload on every collection, and the web
// service compares the serialized value to decide whether an alert changed.
func sortedFacts(roots map[string]Fact) []Fact {
	facts := make([]Fact, 0, len(roots))
	for _, f := range roots {
		facts = append(facts, f)
	}
	sort.Slice(facts, func(i, j int) bool {
		if facts[i].Pool != facts[j].Pool {
			return facts[i].Pool < facts[j].Pool
		}
		return facts[i].Dataset < facts[j].Dataset
	})
	return facts
}

// dockerRootFact maps the Docker data-root path onto the dataset that holds
// it. A root outside every monitored pool — the healthy case, and also the
// case where Docker lives on the boot pool — yields nothing.
func dockerRootFact(table map[string]string, root string) (Fact, bool) {
	root = strings.TrimSpace(root)
	if root == "" {
		return Fact{}, false
	}
	dataset, ok := resolveDataset(table, root)
	if !ok {
		return Fact{}, false
	}
	pool, _, _ := strings.Cut(dataset, "/")
	if pool == "" {
		return Fact{}, false
	}
	return Fact{Kind: DockerRoot, Pool: pool, Dataset: dataset, Path: root}, true
}

// resolveDataset returns the dataset whose mountpoint is the longest path
// prefix of p. Matching is per path component, so /mnt/tank does not claim
// /mnt/tank-backup.
func resolveDataset(table map[string]string, p string) (dataset string, ok bool) {
	p = cleanPath(p)
	best := ""
	for mountpoint, ds := range table {
		mp := cleanPath(mountpoint)
		if p != mp && !strings.HasPrefix(p, strings.TrimSuffix(mp, "/")+"/") {
			continue
		}
		if !ok || len(mp) > len(best) {
			best, dataset, ok = mp, ds, true
		}
	}
	return dataset, ok
}

// cleanPath strips a trailing slash, keeping "/" itself intact.
func cleanPath(p string) string {
	if p == "/" {
		return p
	}
	return strings.TrimSuffix(p, "/")
}
