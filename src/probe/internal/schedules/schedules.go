// Package schedules serves TrueNAS' scheduled-task registry (#236) with each
// task's paths resolved to datasets. See the row in src/probe/AGENTS.md.
package schedules

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

type FetchFn func(ctx context.Context) (platform.TaskRegistry, error)

type Collector struct {
	mountTableFn func() map[string]string // mountpoint → dataset
	fetch        FetchFn
	ttl          time.Duration
	timeout      time.Duration
	now          func() time.Time
	log          *slog.Logger

	mu          sync.Mutex
	cached      *platform.TaskRegistry
	cachedAt    time.Time
	cachedTTL   time.Duration
	abandonedAt time.Time
}

const (
	// Tasks change when a human edits one, and core asks every tick.
	DefaultTTL     = 5 * time.Minute
	defaultTimeout = 20 * time.Second
	retryFloor     = time.Minute
)

func NewCollector(mountTableFn func() map[string]string, fetch FetchFn, log *slog.Logger) *Collector {
	return &Collector{
		mountTableFn: mountTableFn,
		fetch:        fetch,
		ttl:          DefaultTTL,
		timeout:      defaultTimeout,
		now:          time.Now,
		log:          log,
	}
}

// Registry is false only when no read has ever succeeded; a failed refresh
// keeps serving the last good answer, as attachments do.
func (c *Collector) Registry() (platform.TaskRegistry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	stale := c.cached == nil || c.now().Sub(c.cachedAt) >= c.cachedTTL
	backingOff := !c.abandonedAt.IsZero() && c.now().Sub(c.abandonedAt) < retryFloor
	if stale && !backingOff && c.fetch != nil {
		ctx, cancel := context.WithTimeout(context.Background(), c.timeout)
		registry, err := c.fetch(ctx)
		cancel()
		if err == nil {
			// Paths resolved against no mount table are retried soon, not held for the full TTL.
			c.cachedTTL = c.ttl
			if !c.resolve(&registry) {
				c.cachedTTL = min(c.ttl, retryFloor)
			}
			c.cached = &registry
			c.cachedAt = c.now()
			c.abandonedAt = time.Time{}
		} else {
			c.log.Debug("scheduled-task registry not read", "err", err)
			c.abandonedAt = c.now()
		}
	}
	if c.cached == nil {
		return platform.TaskRegistry{}, false
	}
	return clone(*c.cached), true
}

// resolve fills Datasets for path-keyed tasks from the live mount table; a path
// on no mounted dataset stays unresolved rather than guessed from /mnt. It is
// false when a task has paths but there was no mount table to resolve them by.
func (c *Collector) resolve(registry *platform.TaskRegistry) bool {
	var mounts map[string]string
	if c.mountTableFn != nil {
		mounts = c.mountTableFn()
	}
	complete := true
	for i, task := range registry.Tasks {
		if len(task.Paths) == 0 {
			continue
		}
		complete = complete && len(mounts) > 0
		datasets := []string{}
		for _, path := range task.Paths {
			if dataset := DatasetFor(path, mounts); dataset != "" {
				datasets = append(datasets, dataset)
			}
		}
		registry.Tasks[i].Datasets = datasets
	}
	return complete
}

// DatasetFor is the dataset whose mountpoint is the longest prefix of path.
func DatasetFor(path string, mounts map[string]string) string {
	best, bestLen := "", -1
	for mountpoint, dataset := range mounts {
		if path != mountpoint && !strings.HasPrefix(path, strings.TrimSuffix(mountpoint, "/")+"/") {
			continue
		}
		if len(mountpoint) > bestLen {
			best, bestLen = dataset, len(mountpoint)
		}
	}
	return best
}

func clone(r platform.TaskRegistry) platform.TaskRegistry {
	out := platform.TaskRegistry{
		Timezone: r.Timezone,
		Covered:  append([]string{}, r.Covered...),
		Tasks:    make([]platform.ScheduledTask, len(r.Tasks)),
	}
	for i, task := range r.Tasks {
		task.Datasets = append([]string{}, task.Datasets...)
		task.Paths = append([]string{}, task.Paths...)
		out.Tasks[i] = task
	}
	return out
}
