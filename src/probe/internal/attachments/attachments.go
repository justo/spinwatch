// Package attachments reports which TrueNAS services and tasks are configured
// against each monitored dataset (#235). See the row in src/probe/CLAUDE.md.
package attachments

import (
	"context"
	"log/slog"
	"sort"
	"sync"
	"time"
)

// Mirrors platform.Attachment rather than importing it, so this package can be
// tested with no transport at all.
type Attachment struct {
	Type    string   `json:"type"`
	Service string   `json:"service,omitempty"`
	Names   []string `json:"names"`
}

type Fact struct {
	Dataset     string       `json:"dataset"`
	Path        string       `json:"path"`
	Attachments []Attachment `json:"attachments"`
}

// Sweep carries what the sweep *covered* alongside what it found, because core
// retires by absence and the two are not the same set: a dataset with nothing
// configured against it yields no Fact, and so does a dataset the sweep never
// saw because its pool is exported. Without Swept those are one answer, and an
// export would read as "the operator deleted every share on this pool".
type Sweep struct {
	Datasets []Fact   `json:"datasets"`
	Swept    []string `json:"swept"`
}

type FetchFn func(ctx context.Context, dataset string) ([]Attachment, error)

// A sweep is one call per monitored dataset, each walking every delegate on the
// NAS, against data that changes when a human edits a share — hence the cache.
type Collector struct {
	mountTableFn func() map[string]string // mountpoint → dataset
	fetch        FetchFn
	ttl          time.Duration
	timeout      time.Duration
	now          func() time.Time
	log          *slog.Logger

	mu          sync.Mutex
	cached      *Sweep
	cachedAt    time.Time
	abandonedAt time.Time
}

const (
	DefaultTTL = 10 * time.Minute
	// The whole sweep's budget, not one call's: many datasets must not be able
	// to hold /platform/attachments open for minutes.
	defaultSweepTimeout = 20 * time.Second
	// A sweep that cannot finish inside the budget fails the same way every
	// time, and core asks every tick. Without this floor that pathology is a
	// permanent 503 plus a permanent full-length sweep against middlewared;
	// with it a transient failure still costs about a tick, not ten minutes.
	retryFloor = 2 * time.Minute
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

// Facts re-sweeps once the cache has aged past the TTL. The bool is false when
// there is nothing to serve — no sweep has ever completed and this one could
// not either. It is not an empty answer: core retires by absence, so "this
// probe cannot look" must never reach it as "nothing is configured".
func (c *Collector) Facts() (Sweep, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.stale() && !c.backingOff() {
		sweep, ok := c.collect()
		if ok {
			c.cached = &sweep
			c.cachedAt = c.now()
			c.abandonedAt = time.Time{}
		} else {
			c.abandonedAt = c.now()
		}
		// An abandoned sweep leaves the stale answer standing: a middlewared
		// restart must not blank the panel.
	}
	if c.cached == nil {
		return Sweep{}, false
	}
	return c.cached.clone(), true
}

func (c *Collector) stale() bool {
	return c.cached == nil || c.now().Sub(c.cachedAt) >= c.ttl
}

func (c *Collector) backingOff() bool {
	return !c.abandonedAt.IsZero() && c.now().Sub(c.abandonedAt) < retryFloor
}

// Deep, not shallow: a Fact holds a slice of Attachment and each of those holds
// a slice of names, so copying only the outer one leaves a caller able to write
// through into what every later request serves.
func (s Sweep) clone() Sweep {
	out := Sweep{Datasets: append([]Fact(nil), s.Datasets...), Swept: append([]string(nil), s.Swept...)}
	for i, f := range out.Datasets {
		attached := append([]Attachment(nil), f.Attachments...)
		for j, a := range attached {
			attached[j].Names = append([]string(nil), a.Names...)
		}
		out.Datasets[i].Attachments = attached
	}
	return out
}

// collect returns ok=false for an answer the caller must not cache.
func (c *Collector) collect() (sweep Sweep, ok bool) {
	if c.fetch == nil || c.mountTableFn == nil {
		return Sweep{}, false
	}
	mountTable := c.mountTableFn()
	if len(mountTable) == 0 {
		return Sweep{}, false
	}

	ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
	defer cancel()

	// Sorted so the payload is stable across sweeps.
	paths := make([]string, 0, len(mountTable))
	for path := range mountTable {
		paths = append(paths, path)
	}
	sort.Strings(paths)

	facts := []Fact{}
	swept := make([]string, 0, len(paths))
	for _, path := range paths {
		attached, err := c.fetch(ctx, mountTable[path])
		if err != nil {
			// Core retires by absence, so half a sweep would retire every
			// dataset it never reached. Abandon the whole thing.
			c.log.Debug("dataset attachment sweep abandoned", "dataset", mountTable[path], "err", err)
			return Sweep{}, false
		}
		swept = append(swept, mountTable[path])
		if len(attached) == 0 {
			continue
		}
		facts = append(facts, Fact{Dataset: mountTable[path], Path: path, Attachments: attached})
	}
	sort.Slice(facts, func(i, j int) bool { return facts[i].Dataset < facts[j].Dataset })
	sort.Strings(swept)
	return Sweep{Datasets: facts, Swept: swept}, true
}
