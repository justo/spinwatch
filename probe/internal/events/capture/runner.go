package capture

import (
	"log/slog"
	"sync"
	"time"

	"github.com/justo/spinwatch/probe/internal/events"
	"github.com/justo/spinwatch/probe/internal/events/attribution"
)

// Runner manages a fanotify listener and populates a Buffer with events.
type Runner struct {
	buf        *events.Buffer
	discoverFn func() []string
	attributor *attribution.Attributor
	log        *slog.Logger

	mu           sync.RWMutex
	currentPaths []string

	// Coalescing state — only touched by processEvents on the Run goroutine,
	// so no locking is needed.
	lastPID  int
	lastPath string
	lastOp   string
	lastAt   time.Time
}

// NewRunner creates a Runner. discoverFn is called periodically to refresh watch paths.
// Pass nil attributor to disable process attribution.
func NewRunner(buf *events.Buffer, discoverFn func() []string, attributor *attribution.Attributor, log *slog.Logger) *Runner {
	if attributor == nil {
		attributor = attribution.NewAttributor(nil)
	}
	return &Runner{buf: buf, discoverFn: discoverFn, attributor: attributor, log: log}
}

// WatchPaths returns the most recently discovered set of watch paths.
func (r *Runner) WatchPaths() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]string, len(r.currentPaths))
	copy(out, r.currentPaths)
	return out
}

func (r *Runner) setPaths(paths []string) {
	r.mu.Lock()
	r.currentPaths = paths
	r.mu.Unlock()
}
