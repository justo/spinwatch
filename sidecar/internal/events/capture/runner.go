package capture

import (
	"log/slog"

	"github.com/justo/spinwatch/sidecar/internal/events"
	"github.com/justo/spinwatch/sidecar/internal/events/attribution"
)

// Runner manages a fanotify listener and populates a Buffer with events.
type Runner struct {
	buf        *events.Buffer
	watchPaths []string
	attributor *attribution.Attributor
	log        *slog.Logger
}

// NewRunner creates a Runner. Pass nil attributor to disable process attribution.
func NewRunner(buf *events.Buffer, watchPaths []string, attributor *attribution.Attributor, log *slog.Logger) *Runner {
	if attributor == nil {
		attributor = attribution.NewAttributor(nil)
	}
	return &Runner{buf: buf, watchPaths: watchPaths, attributor: attributor, log: log}
}
