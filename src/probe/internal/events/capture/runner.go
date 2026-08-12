package capture

import (
	"log/slog"
	"sort"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/events/attribution"
)

// Runner manages a fanotify listener and populates a Buffer with events.
type Runner struct {
	buf        *events.Buffer
	attributor *attribution.Attributor
	log        *slog.Logger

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
// mountpoint→dataset table; its keys are the fanotify watch paths. The table
// is fixed for the Runner's lifetime — pool or mount changes require an app
// restart. Pass nil attributor to disable process attribution.
func NewRunner(buf *events.Buffer, mountTable map[string]string, attributor *attribution.Attributor, log *slog.Logger) *Runner {
	if attributor == nil {
		attributor = attribution.NewAttributor(nil)
	}
	r := &Runner{buf: buf, attributor: attributor, log: log}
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
