// Package attachments reports which TrueNAS services and tasks are configured
// against each monitored dataset (#235). See the row in src/probe/CLAUDE.md.
package attachments

import (
	"context"
	"fmt"
	"log/slog"
	"sort"
	"strings"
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

// Swept is what the sweep covered, not what it found: core retires by absence,
// and a dataset with nothing on it and one that could not be read both yield no
// Fact. Only a dataset in Swept was answered for.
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
	callTimeout  time.Duration
	budget       time.Duration
	now          func() time.Time
	log          *slog.Logger

	mu          sync.Mutex
	cached      *Sweep
	cachedAt    time.Time
	abandonedAt time.Time
	sweeping    bool
	inflight    sync.WaitGroup
	reported    string
	reportedAt  time.Time
}

const (
	DefaultTTL = 10 * time.Minute
	// UNVALIDATED(#284): both picked, not measured. Each call walks every
	// delegate; if one call routinely outlasts callTimeout every sweep reports
	// that dataset failed, and a sweep outlasting budget leaves its tail to the next.
	defaultCallTimeout = 15 * time.Second
	defaultBudget      = 5 * time.Minute
	// A sweep in which nothing could be read fails the same way every time, and
	// core asks every tick; this floor keeps that from being a full sweep against
	// middlewared per tick.
	retryFloor = 2 * time.Minute
	// A failure that has not changed is re-logged at Warn this often, not per sweep.
	rewarnEvery = time.Hour
	// Per-dataset Warn lines per report; the rest are counted in the summary.
	maxDatasetWarns = 5
)

func NewCollector(mountTableFn func() map[string]string, fetch FetchFn, log *slog.Logger) *Collector {
	return &Collector{
		mountTableFn: mountTableFn,
		fetch:        fetch,
		ttl:          DefaultTTL,
		callTimeout:  defaultCallTimeout,
		budget:       defaultBudget,
		now:          time.Now,
		log:          log,
	}
}

// Facts serves the last sweep and starts the next in the background once it is
// stale — a sweep outlasts core's request timeout. false means no sweep has ever
// answered, which core must not read as "nothing is configured".
func (c *Collector) Facts() (Sweep, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.stale() && !c.backingOff() && !c.sweeping {
		c.sweeping = true
		c.inflight.Add(1)
		go c.sweep(c.cached)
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

func (c *Collector) sweep(prev *Sweep) {
	defer c.inflight.Done()
	r := c.collect(prev)

	c.mu.Lock()
	defer c.mu.Unlock()
	c.sweeping = false
	c.report(r)
	if r.ok {
		c.cached = &r.sweep
		c.cachedAt = c.now()
		c.abandonedAt = time.Time{}
		return
	}
	// An abandoned sweep leaves the stale answer standing: a middlewared restart
	// must not blank the panel.
	c.abandonedAt = c.now()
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

type result struct {
	sweep     Sweep
	ok        bool
	attempted int
	failed    map[string]error
	unreached int
	reason    string // why there is no answer, when there is none and nothing failed
}

// A failed dataset is left out of Swept and the rest is served, so core keeps
// its stored rows. ok=false is an answer the caller must not cache.
func (c *Collector) collect(prev *Sweep) result {
	if c.fetch == nil || c.mountTableFn == nil {
		return result{reason: "no transport"}
	}
	mountTable := c.mountTableFn()
	if len(mountTable) == 0 {
		return result{reason: "no mount table yet"}
	}
	paths := sweepable(mountTable)
	if len(paths) == 0 {
		return result{ok: true, reason: "only internal datasets mounted", sweep: Sweep{Datasets: []Fact{}, Swept: []string{}}}
	}

	ctx, cancel := context.WithTimeout(context.Background(), c.budget)
	defer cancel()

	r := result{failed: map[string]error{}, sweep: Sweep{Datasets: []Fact{}, Swept: []string{}}}
	for i, dataset := range order(paths, prev) {
		if ctx.Err() != nil {
			r.unreached = len(paths) - i
			break
		}
		callCtx, callCancel := context.WithTimeout(ctx, c.callTimeout)
		attached, err := c.fetch(callCtx, dataset)
		callCancel()
		r.attempted++
		if err != nil {
			if ctx.Err() != nil {
				r.attempted--
				r.unreached = len(paths) - i
				break
			}
			r.failed[dataset] = err
			continue
		}
		r.sweep.Swept = append(r.sweep.Swept, dataset)
		if len(attached) > 0 {
			r.sweep.Datasets = append(r.sweep.Datasets, Fact{Dataset: dataset, Path: paths[dataset], Attachments: attached})
		}
	}
	// Nothing read at all is the platform being unreachable, not a sweep: serving
	// it would replace a good answer with an empty one.
	r.ok = len(r.sweep.Swept) > 0
	sort.Slice(r.sweep.Datasets, func(i, j int) bool { return r.sweep.Datasets[i].Dataset < r.sweep.Datasets[j].Dataset })
	sort.Strings(r.sweep.Swept)
	return r
}

// sweepable inverts the mount table to dataset → path, one entry per dataset
// (`.system/cores` is mounted twice), minus what middleware cannot resolve.
func sweepable(mountTable map[string]string) map[string]string {
	out := make(map[string]string, len(mountTable))
	for path, dataset := range mountTable {
		if internalDataset(dataset) {
			continue
		}
		if have, ok := out[dataset]; !ok || path < have {
			out[dataset] = path
		}
	}
	return out
}

// Mirrors middleware's is_internal_dataset, which hides these from attachments' lookup (#401).
// UNVALIDATED(#279): read from 25.10 source, not a live answer; if wrong, those
// datasets go unswept and their attachments are never reported.
func internalDataset(name string) bool {
	pool, _, _ := strings.Cut(name, "/")
	if pool == "boot-pool" || pool == "freenas-boot" {
		return true
	}
	for _, internal := range []string{".system", "ix-applications", "ix-apps", ".ix-virt"} {
		if strings.Contains(name, "/"+internal) {
			return true
		}
	}
	return false
}

// Datasets the previous sweep did not answer for go first, so a sweep that
// keeps hitting its budget still covers every dataset over successive runs.
func order(paths map[string]string, prev *Sweep) []string {
	answered := map[string]bool{}
	if prev != nil {
		for _, d := range prev.Swept {
			answered[d] = true
		}
	}
	out := make([]string, 0, len(paths))
	for d := range paths {
		out = append(out, d)
	}
	sort.Slice(out, func(i, j int) bool {
		if answered[out[i]] != answered[out[j]] {
			return !answered[out[i]]
		}
		return out[i] < out[j]
	})
	return out
}

// report logs at Warn when what failed changes, and again hourly while it
// persists; an unchanged failure in between is Debug. Recovery is Info.
func (c *Collector) report(r result) {
	if r.attempted == 0 && r.unreached == 0 {
		c.log.Debug("dataset attachment sweep skipped", "reason", r.reason)
		return
	}
	if len(r.failed) == 0 && r.unreached == 0 {
		if c.reported != "" {
			c.log.Info("dataset attachment sweep complete again", "swept", len(r.sweep.Swept))
		}
		c.reported, c.reportedAt = "", time.Time{}
		return
	}

	failed := make([]string, 0, len(r.failed))
	for d := range r.failed {
		failed = append(failed, d)
	}
	sort.Strings(failed)
	var sig strings.Builder
	for _, d := range failed {
		fmt.Fprintf(&sig, "%s\x1f%v\x1e", d, r.failed[d])
	}
	fmt.Fprintf(&sig, "%d", r.unreached)

	level := slog.LevelWarn
	if sig.String() == c.reported && c.now().Sub(c.reportedAt) < rewarnEvery {
		level = slog.LevelDebug
	} else {
		c.reported, c.reportedAt = sig.String(), c.now()
	}

	for i, d := range failed {
		if i == maxDatasetWarns {
			break
		}
		c.log.Log(context.Background(), level, "dataset attachments unreadable", "dataset", d, "err", r.failed[d])
	}
	msg := "dataset attachment sweep partial; unread datasets keep their last answer"
	if !r.ok {
		msg = "dataset attachment sweep abandoned; nothing could be read"
	}
	c.log.Log(context.Background(), level, msg,
		"swept", len(r.sweep.Swept), "failed", len(failed), "unlisted_failures", max(0, len(failed)-maxDatasetWarns),
		"over_budget", r.unreached)
}
