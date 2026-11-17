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
// by #225.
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

// AppsConfig is where TrueNAS keeps the apps dataset, from docker.config
// (#345). A blank Pool is Apps never configured.
type AppsConfig struct {
	Pool    string
	Dataset string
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
// no canonical mountpoint, and no release in the support window predates the
// Docker apps migration (docs/PLATFORM-SUPPORT.md).
//
// 27's container datasets (`/mnt/.truenas_containers/<pool>`) are absent too: an
// idle container is quiet, so the mount says nothing about the pool (#374).
//
// The Docker data-root is IX_APPS_MOUNT_PATH/docker, a dataset of its own, so
// the socket that used to be asked for it is not needed (#232).
//
// UNVALIDATED(#281): all three paths are observed on 25.10.7 and 27.0.0-RC.1
// (testdata/mountinfo). Stability across 25.04 is still assumed. Since #225 and #345 these are only the fallback for a
// platform that cannot answer, where a miss still produces no fact and no log line.
const (
	appsMount = "/mnt/.ix-apps"
	// daemon.json.py#L21 at TS-25.10.5: data-root is IX_APPS_MOUNT_PATH/docker.
	dockerRootMount = appsMount + "/docker"
)

var canonicalMounts = []struct {
	mountpoint string
	kind       Kind
}{
	{appsMount, AppData},
	{dockerRootMount, DockerRoot},
	{"/var/db/system", SystemDataset},
}

// Collector derives placement facts on demand, caching the result.
//
// Both inputs are cheap but not free — the mount table is copied under a lock
// on every read, the system dataset is a middleware round trip — while what
// they describe changes about as often as the user reconfigures their NAS. The
// web service polls /info every tick.
type Collector struct {
	mountTableFn    func() map[string]string
	systemDatasetFn func(context.Context) (SystemDatasetConfig, error)
	appsFn          func(context.Context) (AppsConfig, error)
	poolNamesFn     func() []string
	ttl             time.Duration
	now             func() time.Time
	log             *slog.Logger

	mu       sync.Mutex
	cached   []Fact
	cachedAt time.Time
}

const DefaultTTL = 10 * time.Minute

// Shared by the platform reads, which run concurrently. The collector holds its
// lock across them and /info waits behind it; Call returns at once when the
// transport is down, so the budget only bounds a middlewared that answers slowly.
const platformReadTimeout = 5 * time.Second

func NewCollector(mountTableFn func() map[string]string, log *slog.Logger) *Collector {
	return &Collector{
		mountTableFn: mountTableFn,
		ttl:          DefaultTTL,
		now:          time.Now,
		log:          log,
	}
}

// SetPoolNames supplies the monitored pools every platform answer is tested
// against.
func (c *Collector) SetPoolNames(poolNames func() []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.poolNamesFn = poolNames
}

// SetSystemDataset attaches the authoritative source for the system dataset
// (#225): the platform's own configuration. Once attached it owns the
// SystemDataset kind outright — a mount-table match that disagrees is a stale
// mount, not a second finding.
func (c *Collector) SetSystemDataset(fn func(context.Context) (SystemDatasetConfig, error)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.systemDatasetFn = fn
}

// SetApps attaches docker.config (#345), which then owns the AppData and
// DockerRoot kinds the way SetSystemDataset owns SystemDataset.
func (c *Collector) SetApps(fn func(context.Context) (AppsConfig, error)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.appsFn = fn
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
	var (
		systemFact                   *Fact
		appFacts                     []Fact
		systemAnswered, appsAnswered bool
		wg                           sync.WaitGroup
	)
	wg.Add(2)
	go func() { defer wg.Done(); systemFact, systemAnswered = c.systemDatasetFact() }()
	go func() { defer wg.Done(); appFacts, appsAnswered = c.appsFacts() }()
	wg.Wait()

	platformFacts := []Fact{}
	owned := map[Kind]bool{}
	if systemAnswered {
		owned[SystemDataset] = true
		if systemFact != nil {
			platformFacts = append(platformFacts, *systemFact)
		}
	}
	if appsAnswered {
		owned[AppData], owned[DockerRoot] = true, true
		platformFacts = append(platformFacts, appFacts...)
	}

	var mountTable map[string]string
	if c.mountTableFn != nil {
		mountTable = c.mountTableFn()
	}
	if len(mountTable) == 0 {
		sortFacts(platformFacts)
		return platformFacts, false
	}

	// Only a platform that actually answered displaces the inferred fact; one
	// that could not is a fallback, not a retraction.
	facts = slices.DeleteFunc(canonicalMountFacts(mountTable), func(f Fact) bool { return owned[f.Kind] })
	facts = append(facts, platformFacts...)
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
	ctx, cancel := context.WithTimeout(context.Background(), platformReadTimeout)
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

// appsFacts reports the configured apps dataset and the Docker data-root
// nested in it, under the same answered/could-not-ask split as
// systemDatasetFact. No pool is Apps unconfigured: answered, nothing to report.
func (c *Collector) appsFacts() (facts []Fact, answered bool) {
	if c.appsFn == nil {
		return nil, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), platformReadTimeout)
	defer cancel()
	apps, err := c.appsFn(ctx)
	if err != nil {
		c.log.Debug("apps placement unavailable — falling back to the mount table", "err", err)
		return nil, false
	}
	if apps.Pool == "" || apps.Dataset == "" || !slices.Contains(c.poolNames(), apps.Pool) {
		return nil, true
	}
	return []Fact{
		{Kind: AppData, Pool: apps.Pool, Dataset: apps.Dataset, Path: appsMount, Source: SourcePlatform},
		{Kind: DockerRoot, Pool: apps.Pool, Dataset: apps.Dataset + "/docker", Path: dockerRootMount, Source: SourcePlatform},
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
// mountTable is the host's mount table, which holds each dataset's *actual*
// mount path rather than its `mountpoint` property: the system dataset shows up
// despite being `mountpoint=legacy`, and an unmounted leftover does not at all.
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

// cleanPath strips a trailing slash, keeping "/" itself intact.
func cleanPath(path string) string {
	if path == "/" {
		return path
	}
	return strings.TrimSuffix(path, "/")
}
