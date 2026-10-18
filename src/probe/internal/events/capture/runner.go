package capture

import (
	"log/slog"
	"maps"
	"slices"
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

	// Marks and the mount trigger go through PID 1's view of the host rather
	// than a /mnt bind, which a catalog app cannot have (#249).
	defaultHostProc = "/proc/1"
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
	hostProc          string

	mu           sync.RWMutex
	mountTable   map[string]string
	currentPaths []string

	resync chan struct{}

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
		hostProc:          defaultHostProc,
		resync:            make(chan struct{}, 1),
	}
	r.setMountTable(mountTable)
	return r
}

// Name satisfies the probe's sensor contract.
func (r *Runner) Name() string { return "fanotify" }

// WatchPaths returns the most recently discovered set of watch paths, sorted.
func (r *Runner) WatchPaths() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return slices.Clone(r.currentPaths)
}

// MountTable is exposed on GET /info so the web service can map event paths
// back to ZFS datasets.
func (r *Runner) MountTable() map[string]string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return maps.Clone(r.mountTable)
}

func (r *Runner) setMountTable(table map[string]string) {
	r.mu.Lock()
	r.mountTable = table
	r.currentPaths = sortedMountpoints(table)
	r.mu.Unlock()
}

func sortedMountpoints(table map[string]string) []string {
	return slices.Sorted(maps.Keys(table))
}

// Resync asks Run to re-derive the watch paths, for a pool set that changed
// without a mount event (#231). Run does the work: updating the table here would
// list paths that were never marked, and the next remark would diff them away.
func (r *Runner) Resync() {
	select {
	case r.resync <- struct{}{}:
	default:
	}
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

func diffPaths(previous, current []string) (added, removed []string) {
	wasWatched := make(map[string]bool, len(previous))
	for _, path := range previous {
		wasWatched[path] = true
	}
	isWatched := make(map[string]bool, len(current))
	for _, path := range current {
		isWatched[path] = true
		if !wasWatched[path] {
			added = append(added, path)
		}
	}
	for _, path := range previous {
		if !isWatched[path] {
			removed = append(removed, path)
		}
	}
	return added, removed
}
