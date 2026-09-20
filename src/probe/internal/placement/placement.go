// Package placement reports which monitored pools host data that is written
// continuously by construction — the Docker data-root, the TrueNAS system
// dataset, app configs.
//
// This is the configuration half of #130: the behavioural half (web-side) can
// only say a pool *is* being kept awake, and only while the workload happens to
// be running, whereas a placement fact says the pool *will* be, and names the
// thing to move. See the `internal/placement/` row in src/probe/CLAUDE.md.
package placement

import (
	"context"
	"log/slog"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// Kind names what was found on a pool. Values are the wire contract with the
// web service's pool_appdata rule.
type Kind string

const (
	// DockerRoot is the Docker daemon's data-root. The part that matters here
	// is every container's stdout/stderr log, appended to continuously.
	DockerRoot Kind = "docker_root"
	// SystemDataset is TrueNAS's `<pool>/.system` — middleware's databases, the
	// audit log and syslog, written every few seconds whether or not anything
	// else on the NAS is doing work.
	SystemDataset Kind = "system_dataset"
	// AppData is the TrueNAS apps dataset (`ix-apps`): per-app config and
	// state, plus the Docker data-root nested inside it.
	AppData Kind = "app_data"
)

// Source is how a finding was established. The distinction is not decoration:
// an inferred fact can only be as current as the mount table, while a
// configuration read answers even when dataset discovery never landed, and is
// the only one that can say whether the pool was chosen deliberately. Graded
// by #175.
type Source string

const (
	SourceMountTable Source = "mount_table"
	SourcePlatform   Source = "platform"
)

// Fact is one placement finding. Dataset and Path are what make the remedy
// actionable — which dataset to move, and a mountpoint the user recognises as
// the pool they were thinking of.
type Fact struct {
	Kind    Kind   `json:"kind"`
	Pool    string `json:"pool"`
	Dataset string `json:"dataset"`
	Path    string `json:"path"`
	Source  Source `json:"source,omitempty"`
	// Only meaningful on a platform-sourced SystemDataset: false means the
	// pool was defaulted onto rather than chosen. A pointer because false is
	// the load-bearing value — `omitempty` on a bool would drop exactly the
	// case the copy turns on — and nil is "no claim" for every other kind.
	PoolSet *bool `json:"pool_set,omitempty"`
}

// SystemDatasetConfig is where TrueNAS says it keeps `<pool>/.system`, from
// systemdataset.config (#225).
type SystemDatasetConfig struct {
	Pool    string
	Dataset string
	Path    string
	PoolSet bool
}

// Middleware pins the live apps and system datasets to these fixed,
// pool-independent mountpoints, so the mountpoint identifies the dataset the
// system is actually using — the *name* does not, because a pool can carry an
// `ix-apps` or `.system` left behind by a migration, a replication target or a
// foreign import, and a leftover is not keeping its pool awake.
//
//	/mnt/.ix-apps   IX_APPS_MOUNT_PATH — https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/docker/state_utils.py#L12
//	/var/db/system  SYSDATASET_PATH    — https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/system_dataset/utils.py#L1
//
// Matching exactly rather than by prefix also collapses the `.system` children
// (`cores`, `samba4`, …) — they mount *under* SYSDATASET_PATH — down to the one
// dataset worth naming: get_system_dataset_spec,
// https://github.com/truenas/middleware/blob/TS-25.10.5/src/middlewared/middlewared/plugins/system_dataset/hierarchy.py#L86-L92
//
// The pre-Docker `ix-applications` (k3s) dataset is deliberately absent: it has
// no canonical mountpoint, and the question is moot anyway because `zfs mount
// -j` needs OpenZFS >= 2.3.0 (preflight.MinZFS), which no TrueNAS release
// predating the Docker apps migration ships.
//
// UNVALIDATED(#281): both paths are observed on 25.10.7 (testdata/zfs), with
// the Docker data-root a dataset inside the apps one. Stability across 25.04
// and 26.0 is still assumed, and a miss produces no fact and no log line — the
// app's highest-value advisory simply never appears.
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
// on every read, the Docker call is a socket round trip — while what they
// describe changes about as often as the user reconfigures their NAS. The web
// service polls /info every tick, so without the TTL this would be a Docker
// request every 30 seconds forever.
type Collector struct {
	mountTableFn    func() map[string]string
	dockerRootFn    func() (string, error) // nil when the Docker socket is absent
	systemDatasetFn func(context.Context) (SystemDatasetConfig, error)
	poolNamesFn     func() []string
	ttl             time.Duration
	now             func() time.Time
	log             *slog.Logger

	mu       sync.Mutex
	cached   []Fact
	cachedAt time.Time
}

const DefaultTTL = 10 * time.Minute

// The collector holds its lock across this, and /info waits behind it. Call
// returns at once when the transport is down, so the budget only bounds a
// middlewared that answers slowly.
const systemDatasetTimeout = 5 * time.Second

// NewCollector accepts a nil dockerRootFn, in which case docker_root facts are
// simply absent — the mount-table findings stand on their own, so a missing
// Docker socket degrades the result rather than failing it.
func NewCollector(mountTableFn func() map[string]string, dockerRootFn func() (string, error), log *slog.Logger) *Collector {
	return &Collector{
		mountTableFn: mountTableFn,
		dockerRootFn: dockerRootFn,
		ttl:          DefaultTTL,
		now:          time.Now,
		log:          log,
	}
}

// SetSystemDataset attaches the authoritative source for the system dataset
// (#225): the platform's own configuration, plus the monitored pool names to
// test it against. Once attached it owns the SystemDataset kind outright — a
// mount-table match that disagrees is a stale mount, not a second finding.
func (c *Collector) SetSystemDataset(fn func(context.Context) (SystemDatasetConfig, error), poolNames func() []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.systemDatasetFn = fn
	c.poolNamesFn = poolNames
}

// Facts returns the current findings, recollecting once the cached set has aged
// past the TTL. Never nil.
func (c *Collector) Facts() []Fact {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cached == nil || c.now().Sub(c.cachedAt) >= c.ttl {
		facts, classified := c.collect()
		if classified {
			c.cached = facts
			c.cachedAt = c.now()
		} else if c.cached == nil {
			// No mount table yet — dataset discovery has not landed. Whatever
			// configuration established on its own still stands; the rest is
			// not worth holding for a TTL, so serve it and look again on the
			// next poll.
			return facts
		}
	}
	return append([]Fact(nil), c.cached...)
}

// collect returns classified=false when there was no mount table to work from,
// an answer the caller must not cache. The platform reads are exempt from that:
// they describe configuration and need no mount table, which is the point —
// dataset discovery failing must not also hide the highest-value finding there
// is (#225).
func (c *Collector) collect() (facts []Fact, classified bool) {
	systemFact, answered := c.systemDatasetFact()

	var mountTable map[string]string
	if c.mountTableFn != nil {
		mountTable = c.mountTableFn()
	}
	if len(mountTable) == 0 {
		if systemFact != nil {
			return []Fact{*systemFact}, false
		}
		return []Fact{}, false
	}

	facts = canonicalMountFacts(mountTable)
	// Only a platform that actually answered displaces the inferred fact; one
	// that could not is a fallback, not a retraction.
	if answered {
		facts = slices.DeleteFunc(facts, func(f Fact) bool { return f.Kind == SystemDataset })
		if systemFact != nil {
			facts = append(facts, *systemFact)
		}
	}

	if c.dockerRootFn != nil {
		root, err := c.dockerRootFn()
		if err != nil {
			c.log.Debug("docker data-root unavailable — placement facts limited to the mount table", "err", err)
		} else if fact, found := dockerRootFact(mountTable, root); found {
			facts = append(facts, fact)
		}
	}
	sortFacts(facts)
	return facts, true
}

// systemDatasetFact reports the configured system dataset when it sits on a
// monitored pool. `answered` separates the two silences that follow: a
// boot-pool placement is the good case and settles the question, while a
// transport that could not answer settles nothing.
func (c *Collector) systemDatasetFact() (fact *Fact, answered bool) {
	if c.systemDatasetFn == nil {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), systemDatasetTimeout)
	defer cancel()
	sys, err := c.systemDatasetFn(ctx)
	if err != nil {
		c.log.Debug("system dataset placement unavailable — falling back to the mount table", "err", err)
		return nil, false
	}
	if sys.Pool == "" || sys.Dataset == "" || !slices.Contains(c.poolNames(), sys.Pool) {
		return nil, true
	}
	return &Fact{
		Kind:    SystemDataset,
		Pool:    sys.Pool,
		Dataset: sys.Dataset,
		Path:    sys.Path,
		Source:  SourcePlatform,
		PoolSet: &sys.PoolSet,
	}, true
}

func (c *Collector) poolNames() []string {
	if c.poolNamesFn == nil {
		return nil
	}
	return c.poolNamesFn()
}

// canonicalMountFacts reports the live apps and system datasets, identified by
// the mountpoint the host has them mounted at.
//
// mountTable is what `zfs mount -j` returned, and that command reads
// /proc/self/mounts and reports each entry's *actual* mount path rather than
// its `mountpoint` property — see the `argc == 0` branch of zfs_do_mount,
// https://github.com/openzfs/zfs/blob/zfs-2.3.4/cmd/zfs/zfs_main.c#L7613 Two
// consequences this relies on: the system dataset shows up despite being
// `mountpoint=legacy` and mounted imperatively by middleware, and an unmounted
// leftover does not show up at all.
func canonicalMountFacts(mountTable map[string]string) []Fact {
	datasetByMountpoint := make(map[string]string, len(mountTable))
	for mountpoint, dataset := range mountTable {
		datasetByMountpoint[cleanPath(mountpoint)] = dataset
	}

	factsByDataset := make(map[string]Fact)
	for _, canonical := range canonicalMounts {
		dataset, mounted := datasetByMountpoint[canonical.mountpoint]
		if !mounted {
			continue
		}
		pool, _, _ := strings.Cut(dataset, "/")
		if pool == "" {
			continue
		}
		factsByDataset[dataset] = Fact{
			Kind:    canonical.kind,
			Pool:    pool,
			Dataset: dataset,
			Path:    canonical.mountpoint,
			Source:  SourceMountTable,
		}
	}
	return sortedFacts(factsByDataset)
}

// sortedFacts imposes a stable order: map iteration would reshuffle /info's
// payload on every collection, and the web service compares the serialized
// value to decide whether an alert changed.
func sortedFacts(factsByDataset map[string]Fact) []Fact {
	facts := make([]Fact, 0, len(factsByDataset))
	for _, fact := range factsByDataset {
		facts = append(facts, fact)
	}
	sortFacts(facts)
	return facts
}

func sortFacts(facts []Fact) {
	sort.Slice(facts, func(i, j int) bool {
		if facts[i].Pool != facts[j].Pool {
			return facts[i].Pool < facts[j].Pool
		}
		return facts[i].Dataset < facts[j].Dataset
	})
}

// dockerRootFact maps the Docker data-root onto the dataset holding it. A root
// outside every monitored pool — the healthy case, and also Docker on the boot
// pool — yields nothing.
func dockerRootFact(mountTable map[string]string, root string) (Fact, bool) {
	root = strings.TrimSpace(root)
	if root == "" {
		return Fact{}, false
	}
	dataset, found := resolveDataset(mountTable, root)
	if !found {
		return Fact{}, false
	}
	pool, _, _ := strings.Cut(dataset, "/")
	if pool == "" {
		return Fact{}, false
	}
	return Fact{Kind: DockerRoot, Pool: pool, Dataset: dataset, Path: root, Source: SourceMountTable}, true
}

// resolveDataset returns the dataset whose mountpoint is the longest path
// prefix of path. Matching is per path component, so /mnt/tank does not claim
// /mnt/tank-backup.
func resolveDataset(mountTable map[string]string, path string) (dataset string, found bool) {
	path = cleanPath(path)
	longestMount := ""
	for rawMountpoint, candidate := range mountTable {
		mountpoint := cleanPath(rawMountpoint)
		if path != mountpoint && !strings.HasPrefix(path, strings.TrimSuffix(mountpoint, "/")+"/") {
			continue
		}
		if !found || len(mountpoint) > len(longestMount) {
			longestMount, dataset, found = mountpoint, candidate, true
		}
	}
	return dataset, found
}

// cleanPath strips a trailing slash, keeping "/" itself intact.
func cleanPath(path string) string {
	if path == "/" {
		return path
	}
	return strings.TrimSuffix(path, "/")
}
