// Package attachments reports, per monitored dataset, the TrueNAS services and
// tasks configured against it — SMB shares, cloud sync tasks, apps, snapshot
// tasks and the rest (#235).
//
// This answers a question neither the knowledge base nor fanotify can. The KB
// says what a program is generically; fanotify says a path was touched. Only
// the platform knows that *this* path is the operator's SMB share "Media" and
// their cloud sync task "Offsite nightly". See the `internal/attachments/` row
// in src/probe/CLAUDE.md.
package attachments

import (
	"context"
	"log/slog"
	"sort"
	"sync"
	"time"
)

// Attachment mirrors platform.Attachment. Declared here rather than imported so
// this package does not depend on the transport, which is what lets it be
// tested with no middleware at all.
type Attachment struct {
	Type    string   `json:"type"`
	Service string   `json:"service,omitempty"`
	Names   []string `json:"names"`
}

// Fact is one dataset's attachments. Path travels with them because the
// delegates matched on it, and a reader recognises the mountpoint.
type Fact struct {
	Dataset     string       `json:"dataset"`
	Path        string       `json:"path"`
	Attachments []Attachment `json:"attachments"`
}

// FetchFn asks the platform what uses one mountpoint.
type FetchFn func(ctx context.Context, path string) ([]Attachment, error)

// Collector answers per-dataset, caching the whole sweep.
//
// One call per monitored dataset is not free — each walks every registered
// delegate on the NAS — while what it describes changes when a human edits a
// share. So the sweep is cached like placement facts are, and for the same
// reason: core polls this every tick and it describes configuration.
type Collector struct {
	mountTableFn func() map[string]string // mountpoint → dataset
	fetch        FetchFn
	ttl          time.Duration
	timeout      time.Duration
	now          func() time.Time
	log          *slog.Logger

	mu       sync.Mutex
	cached   []Fact
	cachedAt time.Time
}

const (
	DefaultTTL = 10 * time.Minute
	// Budget for the whole sweep, not one call: a NAS with many datasets must
	// not be able to hold /platform/attachments open for minutes.
	defaultSweepTimeout = 20 * time.Second
)

func NewCollector(mountTableFn func() map[string]string, fetch FetchFn, log *slog.Logger) *Collector {
	return &Collector{
		mountTableFn: mountTableFn,
		fetch:        fetch,
		ttl:          DefaultTTL,
		timeout:      defaultSweepTimeout,
		now:          time.Now,
		log:          log,
	}
}

// Facts returns the current findings, re-sweeping once the cache has aged past
// the TTL. Never nil.
func (c *Collector) Facts() []Fact {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cached == nil || c.now().Sub(c.cachedAt) >= c.ttl {
		facts, swept := c.collect()
		if swept {
			c.cached = facts
			c.cachedAt = c.now()
		} else if c.cached == nil {
			// A sweep that could not run is not an answer, so it is not cached.
			// Serving the previous one is deliberate: attachments are
			// configuration, and a middlewared restart must not blank the panel.
			return []Fact{}
		}
	}
	return append([]Fact(nil), c.cached...)
}

// collect returns swept=false when there was nothing to ask or nobody to ask,
// an answer the caller must not cache.
func (c *Collector) collect() (facts []Fact, swept bool) {
	if c.fetch == nil || c.mountTableFn == nil {
		return []Fact{}, false
	}
	mountTable := c.mountTableFn()
	if len(mountTable) == 0 {
		return []Fact{}, false
	}

	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()

	// One dataset can be mounted once, so the mount table is already the unit of
	// work; sorting makes the payload stable, which is what lets core compare
	// snapshots instead of reconciling every tick.
	paths := make([]string, 0, len(mountTable))
	for path := range mountTable {
		paths = append(paths, path)
	}
	sort.Strings(paths)

	facts = []Fact{}
	for _, path := range paths {
		attached, err := c.fetch(ctx, path)
		if err != nil {
			// A partial sweep is worse than a stale one: core reconciles against
			// what this returns, so half an answer would retire the attachments
			// of every dataset the sweep never reached. Abandon the whole thing.
			c.log.Debug("dataset attachment sweep abandoned", "path", path, "err", err)
			return []Fact{}, false
		}
		if len(attached) == 0 {
			continue
		}
		facts = append(facts, Fact{Dataset: mountTable[path], Path: path, Attachments: attached})
	}
	sort.Slice(facts, func(i, j int) bool { return facts[i].Dataset < facts[j].Dataset })
	return facts, true
}
