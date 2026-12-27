package zfs

import (
	"fmt"
	"log/slog"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// DatasetAtime is one mounted dataset's atime and relatime with where each
// value comes from (#77). See the internal/zfs/ row in src/probe/AGENTS.md.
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

type atimeFetchFn func(pools []string) (string, error)

func zfsGetAtime(pools []string) (string, error) {
	out, err := hostcmd.ZfsGetAtime(pools)
	return string(out), err
}

const (
	defaultAtimeTTL = 10 * time.Minute
	atimeRetryFloor = 2 * time.Minute
)

// AtimeCollector caches one read per pool. The walk can miss ARC and spin a parked
// drive up, so a pool whose drives are not known to be awake keeps its last answer.
type AtimeCollector struct {
	mountTableFn func() map[string]string
	poolNamesFn  func() []string
	awakeFn      func(pool string) bool
	fetch        atimeFetchFn
	ttl          time.Duration
	now          func() time.Time
	log          *slog.Logger

	mu     sync.Mutex
	reads  map[string]atimeRead
	cached []DatasetAtime
	have   bool
}

// atimeRead is a pool's last good read, every dataset in it mounted or not.
type atimeRead struct {
	datasets []DatasetAtime
	at       time.Time
	failedAt time.Time
}

func NewAtimeCollector(mountTable func() map[string]string, poolNames func() []string, awake func(pool string) bool, log *slog.Logger) *AtimeCollector {
	return &AtimeCollector{
		mountTableFn: mountTable,
		poolNamesFn:  poolNames,
		awakeFn:      awake,
		fetch:        zfsGetAtime,
		ttl:          defaultAtimeTTL,
		now:          time.Now,
		log:          log,
	}
}

// Datasets is false only while no pool has been read; a pool not read yet is
// left out, and one that cannot be refreshed keeps its last good answer.
func (c *AtimeCollector) Datasets() ([]DatasetAtime, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	pools, mountTable := c.poolNamesFn(), c.mountTableFn()
	// Discovery pending, not a NAS with nothing mounted: answering from it would blank every atime finding.
	if len(pools) > 0 && len(mountTable) > 0 {
		c.collect(pools, mountTable)
	}
	if !c.have {
		return nil, false
	}
	return append([]DatasetAtime(nil), c.cached...), true
}

func (c *AtimeCollector) collect(pools []string, mountTable map[string]string) {
	mounted := map[string]bool{}
	for _, dataset := range mountTable {
		mounted[dataset] = true
	}
	reads := make(map[string]atimeRead, len(pools))
	c.cached, c.have = nil, false
	for _, pool := range pools {
		read := c.refresh(pool)
		reads[pool] = read
		c.have = c.have || !read.at.IsZero()
		for _, d := range read.datasets {
			if mounted[d.Dataset] {
				c.cached = append(c.cached, d)
			}
		}
	}
	c.reads = reads
}

// refresh reads one pool per command, so the power check directly precedes the
// read it vouches for and one pool's failure is not another's.
func (c *AtimeCollector) refresh(pool string) atimeRead {
	read := c.reads[pool]
	fresh := !read.at.IsZero() && c.now().Sub(read.at) < c.ttl
	backingOff := !read.failedAt.IsZero() && c.now().Sub(read.failedAt) < atimeRetryFloor
	if fresh || backingOff || !c.awakeFn(pool) {
		return read
	}
	out, err := c.fetch([]string{pool})
	var datasets []DatasetAtime
	if err == nil {
		datasets, err = ParseAtime(out)
	}
	if err != nil {
		read.failedAt = c.now()
		if c.log != nil {
			c.log.Warn("zfs atime read failed", "pool", pool, "err", err)
		}
		return read
	}
	return atimeRead{datasets: datasets, at: c.now()}
}
