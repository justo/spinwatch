package capture

import (
	"log/slog"

	"github.com/justo/spinwatch/sidecar/internal/events"
)

// NameResolver resolves a container ID to its human-readable name.
// Implementations must be safe for concurrent use.
type NameResolver interface {
	Resolve(id string) string
}

type noopResolver struct{}

func (noopResolver) Resolve(string) string { return "" }

// Runner manages a fanotify listener and populates a Buffer with events.
type Runner struct {
	buf        *events.Buffer
	watchPaths []string
	resolver   NameResolver
	log        *slog.Logger
}

// NewRunner creates a Runner. Pass nil resolver to disable container name resolution.
func NewRunner(buf *events.Buffer, watchPaths []string, resolver NameResolver, log *slog.Logger) *Runner {
	if resolver == nil {
		resolver = noopResolver{}
	}
	return &Runner{buf: buf, watchPaths: watchPaths, resolver: resolver, log: log}
}
