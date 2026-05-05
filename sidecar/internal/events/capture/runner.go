package capture

import (
	"log/slog"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/justo/spinwatch/sidecar/internal/events"
	"github.com/justo/spinwatch/sidecar/internal/events/attribution"
)

// fatraceLineRE matches lines emitted by the fatrace binary:
//
//	process(pid):TYPE path
var fatraceLineRE = regexp.MustCompile(`^(\S+)\((\d+)\):[A-Z]+\s+(.+)$`)

// parseFatraceLine parses a single line of fatrace text output into an Event.
// Returns false if the line does not match the expected format.
func parseFatraceLine(line string) (events.Event, bool) {
	m := fatraceLineRE.FindStringSubmatch(strings.TrimSpace(line))
	if m == nil {
		return events.Event{}, false
	}
	pid, _ := strconv.Atoi(m[2])
	return events.Event{Process: m[1], PID: pid, Path: m[3], At: time.Now()}, true
}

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
