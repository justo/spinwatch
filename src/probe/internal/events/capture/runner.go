package capture

import (
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/events/attribution"
)

// Rediscovery tuning: a late mark costs at most one wake's attribution, so the
// interval buys idle cost, not speed (POLLPRI usually reports sooner). Only zfs
// mounts can move a watch path — the table comes from `zfs mount -j`.
const (
	defaultMountPollInterval = 30 * time.Second
	defaultWatchedFSType     = "zfs"
)

// Runner manages a fanotify listener and populates a Buffer with events.
type Runner struct {
	buf        *events.Buffer
	attributor *attribution.Attributor
	rediscover func() map[string]string
	log        *slog.Logger

	// Mount-watch tuning; the mount tests lower the interval and use tmpfs.
	mountPollInterval time.Duration
	watchedFSType     string

	mu           sync.RWMutex
	mountTable   map[string]string
	currentPaths []string

	// Coalescing state — only touched by processEvents on the Run goroutine,
	// so no locking is needed.
	lastPID  int
	lastPath string
	lastOp   string
	lastAt   time.Time
}

// NewRunner creates a Runner. mountTable is the startup-discovered
// mountpoint→dataset table; its keys are the fanotify watch paths.
//
// rediscover re-derives that table on every mount change — nil keeps it fixed
// for the Runner's lifetime. It must not re-run pool discovery: blkid is a
// startup-only cost (see cmd/main.go). Nil attributor disables attribution.
func NewRunner(buf *events.Buffer, mountTable map[string]string, rediscover func() map[string]string, attributor *attribution.Attributor, log *slog.Logger) *Runner {
	if attributor == nil {
		attributor = attribution.NewAttributor(nil)
	}
	r := &Runner{
		buf:               buf,
		attributor:        attributor,
		rediscover:        rediscover,
		log:               log,
		mountPollInterval: defaultMountPollInterval,
		watchedFSType:     defaultWatchedFSType,
	}
	r.setMountTable(mountTable)
	return r
}

// Name identifies the sensor in logs (satisfies the probe's sensor contract).
func (r *Runner) Name() string { return "fanotify" }

// WatchPaths returns the most recently discovered set of watch paths (sorted).
func (r *Runner) WatchPaths() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]string, len(r.currentPaths))
	copy(out, r.currentPaths)
	return out
}

// MountTable returns a copy of the current mountpoint→dataset table, exposed on
// GET /health so the web service can map event paths back to ZFS datasets.
func (r *Runner) MountTable() map[string]string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make(map[string]string, len(r.mountTable))
	for k, v := range r.mountTable {
		out[k] = v
	}
	return out
}

// setMountTable stores a new table and recomputes the sorted watch-path list.
func (r *Runner) setMountTable(table map[string]string) {
	r.mu.Lock()
	r.mountTable = table
	r.currentPaths = mountpointKeys(table)
	r.mu.Unlock()
}

// mountpointKeys returns the sorted mountpoints of a mount table.
func mountpointKeys(table map[string]string) []string {
	keys := make([]string, 0, len(table))
	for mountpoint := range table {
		keys = append(keys, mountpoint)
	}
	sort.Strings(keys)
	return keys
}

// syncMountTable installs a freshly discovered table, returning the watch paths
// added and removed. Both empty means the change missed every watched dataset.
func (r *Runner) syncMountTable() (added, removed []string) {
	if r.rediscover == nil {
		return nil, nil
	}
	table := r.rediscover()
	if len(table) == 0 {
		// A failed `zfs mount -j` is indistinguishable from an empty table here;
		// dropping the paths on a transient failure would end attribution.
		r.log.Debug("mount change: no datasets discovered, keeping current watch paths")
		return nil, nil
	}
	previous := r.WatchPaths()
	r.setMountTable(table)
	return diffPaths(previous, r.WatchPaths())
}

// diffPaths reports which paths current gained and lost relative to previous.
func diffPaths(previous, current []string) (added, removed []string) {
	prev := make(map[string]bool, len(previous))
	for _, path := range previous {
		prev[path] = true
	}
	cur := make(map[string]bool, len(current))
	for _, path := range current {
		cur[path] = true
		if !prev[path] {
			added = append(added, path)
		}
	}
	for _, path := range previous {
		if !cur[path] {
			removed = append(removed, path)
		}
	}
	return added, removed
}
