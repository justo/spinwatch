package zfs

import (
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// DatasetAtime is one mounted dataset's atime and relatime with where each
// value comes from (#77). See the internal/zfs/ row in src/probe/CLAUDE.md.
type DatasetAtime struct {
	Dataset               string `json:"dataset"`
	Atime                 string `json:"atime"`
	AtimeSource           string `json:"atime_source"`
	AtimeInheritedFrom    string `json:"atime_inherited_from,omitempty"`
	Relatime              string `json:"relatime"`
	RelatimeSource        string `json:"relatime_source"`
	RelatimeInheritedFrom string `json:"relatime_inherited_from,omitempty"`
}

const inheritedPrefix = "inherited from "

// parseSource maps zfs get's SOURCE column. Anything unrecognised fails the
// read: a misread source would tell the operator to change the wrong dataset.
func parseSource(raw string) (source, from string, err error) {
	switch raw {
	case "local", "default", "temporary", "received":
		return raw, "", nil
	case "-":
		return "none", "", nil
	}
	if from, ok := strings.CutPrefix(raw, inheritedPrefix); ok && from != "" {
		return "inherited", from, nil
	}
	return "", "", fmt.Errorf("unknown property source %q", raw)
}

// ParseAtime reads `zfs get -H -p -o name,property,value,source atime,relatime`.
// Fields are tab-separated because a dataset name may contain spaces.
func ParseAtime(out string) ([]DatasetAtime, error) {
	byName := map[string]*DatasetAtime{}
	seen := map[string]map[string]bool{}
	for i, line := range strings.Split(out, "\n") {
		if line == "" {
			continue
		}
		f := strings.Split(line, "\t")
		if len(f) != 4 {
			return nil, fmt.Errorf("line %d: want 4 tab-separated fields, got %d", i+1, len(f))
		}
		name, prop, value, rawSource := f[0], f[1], f[2], f[3]
		if value != "on" && value != "off" {
			return nil, fmt.Errorf("line %d: %s=%q is not on/off", i+1, prop, value)
		}
		source, from, err := parseSource(rawSource)
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", i+1, err)
		}
		d := byName[name]
		if d == nil {
			d = &DatasetAtime{Dataset: name}
			byName[name] = d
			seen[name] = map[string]bool{}
		}
		if seen[name][prop] {
			return nil, fmt.Errorf("line %d: %s repeated for %s", i+1, prop, name)
		}
		seen[name][prop] = true
		switch prop {
		case "atime":
			d.Atime, d.AtimeSource, d.AtimeInheritedFrom = value, source, from
		case "relatime":
			d.Relatime, d.RelatimeSource, d.RelatimeInheritedFrom = value, source, from
		default:
			return nil, fmt.Errorf("line %d: unexpected property %q", i+1, prop)
		}
	}
	result := make([]DatasetAtime, 0, len(byName))
	for name, d := range byName {
		if !seen[name]["atime"] || !seen[name]["relatime"] {
			return nil, fmt.Errorf("%s: atime and relatime must both be reported", name)
		}
		result = append(result, *d)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Dataset < result[j].Dataset })
	return result, nil
}

var errAtimeNotReady = errors.New("zfs atime: discovery pending")

type atimeFetchFn func(pools []string) (string, error)

func zfsGetAtime(pools []string) (string, error) {
	out, err := hostcmd.ZfsGetAtime(pools)
	return string(out), err
}

// UNVALIDATED(#284): the walk is assumed to be answered from ARC. If it reads a
// parked member, the pool wakes every TTL with nothing attributed to the probe.
const (
	defaultAtimeTTL = 10 * time.Minute
	atimeRetryFloor = 2 * time.Minute
)

// AtimeCollector caches the read like placement and attachments: it is
// configuration, and core asks every tick.
type AtimeCollector struct {
	mountTableFn func() map[string]string
	poolNamesFn  func() []string
	fetch        atimeFetchFn
	ttl          time.Duration
	now          func() time.Time
	log          *slog.Logger

	mu       sync.Mutex
	cached   []DatasetAtime
	have     bool
	readAt   time.Time
	failedAt time.Time
}

func NewAtimeCollector(mountTable func() map[string]string, poolNames func() []string, log *slog.Logger) *AtimeCollector {
	return &AtimeCollector{
		mountTableFn: mountTable,
		poolNamesFn:  poolNames,
		fetch:        zfsGetAtime,
		ttl:          defaultAtimeTTL,
		now:          time.Now,
		log:          log,
	}
}

// Datasets is false only when no read has ever succeeded; a failed refresh
// keeps serving the last good answer.
func (c *AtimeCollector) Datasets() ([]DatasetAtime, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	stale := !c.have || c.now().Sub(c.readAt) >= c.ttl
	backingOff := !c.failedAt.IsZero() && c.now().Sub(c.failedAt) < atimeRetryFloor
	if stale && !backingOff {
		got, err := c.collect()
		switch {
		case errors.Is(err, errAtimeNotReady):
			// Discovery pending is not a failed read: look again on the next request, as placement does.
		case err != nil:
			c.failedAt = c.now()
			if c.log != nil {
				c.log.Warn("zfs atime read failed", "err", err)
			}
		default:
			c.cached, c.have, c.readAt, c.failedAt = got, true, c.now(), time.Time{}
		}
	}
	if !c.have {
		return nil, false
	}
	return append([]DatasetAtime(nil), c.cached...), true
}

func (c *AtimeCollector) collect() ([]DatasetAtime, error) {
	if c.mountTableFn == nil || c.poolNamesFn == nil {
		return nil, fmt.Errorf("atime collector not wired")
	}
	pools := c.poolNamesFn()
	mountTable := c.mountTableFn()
	if len(pools) == 0 || len(mountTable) == 0 {
		// Not a pool with nothing mounted: caching this would blank every atime finding for a TTL.
		return nil, errAtimeNotReady
	}
	mounted := map[string]bool{}
	for _, dataset := range mountTable {
		mounted[dataset] = true
	}
	out, err := c.fetch(pools)
	if err != nil {
		return nil, err
	}
	all, err := ParseAtime(out)
	if err != nil {
		return nil, err
	}
	kept := make([]DatasetAtime, 0, len(all))
	for _, d := range all {
		if mounted[d.Dataset] {
			kept = append(kept, d)
		}
	}
	return kept, nil
}
