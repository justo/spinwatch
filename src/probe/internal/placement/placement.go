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
	// AppData is the TrueNAS apps dataset (`ix-apps`, or `ix-applications` on
	// releases predating the Docker migration) — per-app config and state.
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

// Dataset names, relative to the pool root, that are continuously-written by
// construction. Order is the reporting order for a pool that hosts several.
var wellKnownDatasets = []struct {
	name string
	kind Kind
}{
	{".system", SystemDataset},
	{"ix-apps", AppData},
	{"ix-applications", AppData},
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

// wellKnownFacts finds the continuously-written datasets a monitored pool may
// host, one fact per (pool, well-known dataset). The mount table only ever
// contains datasets of pools with a rotational member, so a system dataset
// parked on an SSD pool — the configuration we are recommending — produces
// nothing here.
func wellKnownFacts(table map[string]string) []Fact {
	// Shallowest mount wins: `<pool>/.system` and its dozen children are one
	// finding about one dataset, not thirteen alerts.
	roots := make(map[string]Fact)
	for mountpoint, dataset := range table {
		pool, rest, _ := strings.Cut(dataset, "/")
		if pool == "" || rest == "" {
			continue
		}
		for _, wk := range wellKnownDatasets {
			if rest != wk.name && !strings.HasPrefix(rest, wk.name+"/") {
				continue
			}
			key := pool + "/" + wk.name
			if cur, seen := roots[key]; seen && !shallower(dataset, cur.Dataset) {
				break
			}
			roots[key] = Fact{Kind: wk.kind, Pool: pool, Dataset: dataset, Path: mountpoint}
			break
		}
	}
	return sortedFacts(roots)
}

// shallower reports whether dataset a is the better root for a finding than b.
// Depth first; equal depth falls back to name order, so a pool whose well-known
// dataset is not itself mounted still reports the same child on every
// collection instead of reshuffling with the map iteration.
func shallower(a, b string) bool {
	if len(a) != len(b) {
		return len(a) < len(b)
	}
	return a < b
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
