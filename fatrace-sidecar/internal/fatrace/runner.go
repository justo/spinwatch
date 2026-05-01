package fatrace

import "log/slog"

// Runner manages a fanotify listener and populates a Buffer with events.
type Runner struct {
	buf        *Buffer
	watchPaths []string
	log        *slog.Logger
}

// NewRunner creates a Runner that watches the given paths and adds events to buf.
func NewRunner(buf *Buffer, watchPaths []string, log *slog.Logger) *Runner {
	return &Runner{buf: buf, watchPaths: watchPaths, log: log}
}
