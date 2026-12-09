package capture

import (
	"log/slog"
	"maps"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/events/attribution"
	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

// Rediscovery tuning: a late mark costs at most one wake's attribution, so the
// interval buys idle cost, not speed (POLLPRI usually reports sooner). Only zfs
// mounts can move a watch path — the table comes from the host's mountinfo.
const (
	defaultMountPollInterval = 30 * time.Second
	defaultWatchedFSType     = "zfs"

	// ZFS_SUPER_MAGIC in OpenZFS (include/sys/fs/zfs.h); coreutils' stat -f
	// names the same value "zfs".
	defaultWatchedFSMagic = 0x2fc12fc1

	// The host's table, not ours: our own never shows a dataset created after
	// start, and those are exactly the ones to report as unwatched (#249).
	defaultMountinfoPath = "/proc/1/mountinfo"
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
	watchedFSMagic    int64
	mountinfoPath     string

	// ownMounts reads the container's own mountpoint → dataset table; nil
	// treats every host dataset as reachable.
	ownMounts func() (map[string]string, error)

	// monitorable lists the pools worth watching; nil watches every pool.
	monitorable func() map[string]bool

	mu           sync.RWMutex
	excluded     map[string]bool
	mountTable   map[string]string
	hostMounts   []mounttable.Mount
	byDataset    map[string][]hostMount
	currentPaths []string
	access       []PoolAccess

	resync chan struct{}
	paused atomic.Bool

	// hostPaths is only touched by processEvents on the Run goroutine.
	hostPaths *hostPaths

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
// for the Runner's lifetime. It must not re-run pool discovery, which is
// internal/discovery's own interval. Nil attributor disables attribution.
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
		watchedFSMagic:    defaultWatchedFSMagic,
		mountinfoPath:     defaultMountinfoPath,
		resync:            make(chan struct{}, 1),
		hostPaths:         newHostPaths(),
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

// SetOwnMounts limits the watch paths to datasets mounted into the container,
// and reports the rest on Access. Call it before Run.
func (r *Runner) SetOwnMounts(own func() (map[string]string, error)) {
	r.ownMounts = own
	r.setMountTable(r.MountTable())
}

// Access reports, per pool, which of the host's datasets the container cannot
// reach. Nil until SetOwnMounts.
func (r *Runner) Access() []PoolAccess {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return slices.Clone(r.access)
}

// SetMonitorable limits the watch paths to the pools it returns (#390), so an
// SSD pool's traffic cannot crowd a monitored pool's events out of the buffer.
// Call it before Run; it is re-evaluated on every rediscovery.
func (r *Runner) SetMonitorable(pools func() map[string]bool) {
	r.monitorable = pools
	r.setMountTable(r.MountTable())
}

// ExcludePools stops watching the pools switched off in core. The set arrives
// per /drives request, so the latest one is the setting; a change remarks.
func (r *Runner) ExcludePools(pools map[string]bool) {
	r.mu.Lock()
	changed := !maps.Equal(r.excluded, pools)
	if changed {
		r.excluded = maps.Clone(pools)
	}
	r.mu.Unlock()
	if changed {
		r.Resync()
	}
}

// PauseCapture stops fanotify marks while keeping mount discovery live.
func (r *Runner) PauseCapture(paused bool) {
	if r.paused.Swap(paused) != paused {
		r.Resync()
	}
}

func (r *Runner) setMountTable(table map[string]string) {
	paths := sortedMountpoints(table)
	if watched := r.watchedPools(); watched != nil {
		paths = slices.DeleteFunc(paths, func(path string) bool {
			pool, _, _ := strings.Cut(table[path], "/")
			return !watched(pool)
		})
	}
	var access []PoolAccess
	// No table yet is discovery pending, not a NAS without pools; nil keeps
	// pool_access off /info until there is something to compare.
	if r.ownMounts != nil && len(table) > 0 {
		own, err := r.ownMounts()
		if err != nil {
			r.log.Warn("own mount table unreadable; watching every dataset as if mounted", "err", err)
		} else {
			paths = slices.DeleteFunc(paths, func(path string) bool { return own[path] != table[path] })
			access = poolAccess(table, own)
		}
	}
	mounts, err := mounttable.Read(r.mountinfoPath)
	if err != nil {
		r.log.Warn("host mount roots unreadable; keeping known roots for event paths", "err", err)
		r.mu.RLock()
		mounts = r.hostMounts
		r.mu.RUnlock()
	}
	byDataset := hostMountpoints(mounts, table, paths, r.watchedFSType)
	r.mu.Lock()
	r.mountTable = table
	r.hostMounts = mounts
	r.byDataset = byDataset
	r.currentPaths = paths
	r.access = access
	r.mu.Unlock()
}

// watchedPools reports whether a pool's datasets are marked; nil marks every pool.
func (r *Runner) watchedPools() func(pool string) bool {
	r.mu.RLock()
	excluded := r.excluded
	r.mu.RUnlock()
	if r.monitorable == nil && len(excluded) == 0 {
		return nil
	}
	var monitorable map[string]bool
	if r.monitorable != nil {
		monitorable = r.monitorable()
	}
	return func(pool string) bool {
		return (r.monitorable == nil || monitorable[pool]) && !excluded[pool]
	}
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
		// An unreadable mount table is indistinguishable from an empty one here;
		// dropping the paths would end attribution. The last table is re-filtered
		// instead, since an exclude_pools change is not resent once seen.
		r.log.Debug("mount change: no datasets discovered, keeping current mount table")
		if table = r.MountTable(); len(table) == 0 {
			return nil, nil
		}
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
