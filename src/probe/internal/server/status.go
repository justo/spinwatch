package server

import (
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/attachments"
	"github.com/justo/spinwatch/src/probe/internal/iocapture"
	"github.com/justo/spinwatch/src/probe/internal/placement"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
)

// handleHealth answers in diagnostic mode by design: the container *is* up and
// answering, and a failing liveness check would make an orchestrator kill the
// one process that can explain the fault. This is the only unauthenticated
// route, so what it discloses is exactly "the process is up" (#88).
func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(http.StatusOK)
}

// PowerPollMethod names the one command each tick sends a drive (#414). Core keys
// "is this history from before #414" on when it first sees this value (#409).
const PowerPollMethod = "check_power_mode"

// handleInfo serves the bootstrap handshake: what the probe is watching, how to
// map its paths onto datasets, and whether it passed preflight.
//
// Authenticated, unlike /health: watch_paths and mount_table are host paths and
// dataset names, placement names both plus the Docker data-root, and
// monitored_devices names the drives.
func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	devices, _ := s.resolveDevices()
	slices.Sort(devices)
	watchPaths := s.watchPathsFn()
	var ioStatus iocapture.Status
	if s.ioCapture != nil {
		ioStatus = s.ioCapture.Status()
	}
	captureActive := ioStatus.Available
	if watchPaths == nil || captureActive {
		watchPaths = []string{}
	}
	mountTable := map[string]string{}
	if s.mountTableFn != nil {
		if table := s.mountTableFn(); table != nil {
			mountTable = table
		}
	}
	// Always an array, never null: an older probe omits the key entirely, and
	// that absence is how a caller tells "this probe cannot report placement"
	// apart from "it looked and found nothing".
	facts := []placement.Fact{}
	if s.placementFn != nil {
		if found := s.placementFn(); found != nil {
			facts = found
		}
	}
	body := map[string]any{
		"watch_paths":       watchPaths,
		"mount_table":       mountTable,
		"monitored_devices": devices,
		"placement":         facts,
		"power_poll":        PowerPollMethod,
	}
	if s.ioCapture != nil {
		body["capture"] = ioStatus
		body["enhanced_tracing"] = ioStatus.Enhanced
	}
	// Core replays its stored level whenever this differs (#400), so a restart
	// that came back on LOG_LEVEL is corrected on the next tick.
	if s.logLevel != nil {
		body["log_level"] = LevelName(s.logLevel.Level())
		body["log_level_boot"] = LevelName(s.logLevelBoot)
	}
	// Absent when this probe cannot compare, which is not "everything reached".
	if s.poolAccessFn != nil && !captureActive {
		if access := s.poolAccessFn(); access != nil {
			body["pool_access"] = access
		}
	}
	// One sysfs stat, so it rides the handshake core reads every tick (#427).
	// Absent when unreadable, which core reads as unknown, never as unloaded.
	if s.drivetempFn != nil {
		if loaded, err := s.drivetempFn(); err == nil {
			body["drivetemp_loaded"] = loaded
		}
	}
	if s.sensorsFn != nil {
		failures := s.sensorsFn()
		if failures == nil {
			failures = []SensorStatus{}
		}
		body["sensor_failures"] = failures
	}
	// Verdicts only. /diagnostics carries the platform's last_error, which can
	// name the host, and preflight's check detail. "warn" is what tells a
	// caller a passing report is still worth fetching in full; omitting compat
	// entirely is how a caller learns preflight never ran.
	if s.platformFn != nil {
		body["platform"] = s.platformFn().Summary()
	}
	// Absent when this probe predates live discovery; `stale` distinguishes a
	// layout being served from middlewared's last good answer from one that is
	// current (#231).
	if s.discoveryFn != nil {
		status := s.discoveryFn()
		status.Pending = s.readyFn != nil && !s.readyFn()
		body["discovery"] = status
	}
	if compat := s.compat.Load(); compat != nil {
		body["compat"] = map[string]any{
			"ok":   compat.OK,
			"warn": compat.HasWarnings(),
		}
	}

	writeJSON(w, body)
}

// handleMetrics is ungated in diagnostic mode: a probe that failed preflight
// has an empty buffer, and saying so is more useful than a 503.
func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{
		"event_buffer_size":     s.buf.Count(),
		"event_buffer_capacity": s.buf.Capacity(),
		"dropped_events":        s.buf.Dropped(),
	})
}

// handleDiagnostics serves the full preflight report. Authenticated, because it
// carries host binary names, versions and command stderr — a meaningfully
// richer disclosure than the compat verdict on /info.
func (s *Server) handleDiagnostics(w http.ResponseWriter, r *http.Request) {
	// Preflight never ran reports as an empty passing report, not an error: the
	// schema has no "unevaluated" state, and /info omitting its compat block is
	// what callers read to tell the two apart.
	body := map[string]any{"ok": true, "checks": []preflight.Check{}}
	if compat := s.compat.Load(); compat != nil {
		body["ok"] = compat.OK
		body["checks"] = compat.Checks
	}
	if s.platformFn != nil {
		body["platform"] = s.platformFn()
	}
	writeJSON(w, body)
}

// handleLogLevel adjusts the active slog level through the LevelVar shared with
// the logger's handler, so no restart is needed. 503 when the server was built
// without an adjustable level.
func (s *Server) handleLogLevel(w http.ResponseWriter, r *http.Request) {
	if s.logLevel == nil {
		http.Error(w, "runtime log level not configurable", http.StatusServiceUnavailable)
		return
	}
	requested := r.URL.Query().Get("level")
	if requested == "" {
		http.Error(w, "missing level parameter", http.StatusBadRequest)
		return
	}
	level, known := ParseLevel(requested)
	if !known {
		http.Error(w, "invalid level: must be debug, info, warn, or error", http.StatusBadRequest)
		return
	}
	from := s.logLevel.Level()
	if level < from {
		s.logLevel.Set(level)
	}
	// At the more verbose of the two levels, as core does, so the change is never
	// filtered by itself (#435). Not "level": a second level key misfiles the line.
	s.log.Log(r.Context(), min(from, level), "log level changed", "from", LevelName(from), "to", LevelName(level))
	s.logLevel.Set(level)
	w.WriteHeader(http.StatusNoContent)
}

// LevelName is ParseLevel's inverse, lowercase; a level between the four named
// ones keeps slog's own spelling (e.g. "info+2").
func LevelName(level slog.Level) string {
	return strings.ToLower(level.String())
}

// ParseLevel maps a level name (case-insensitive) to a slog.Level. ok is false
// for unrecognised names.
func ParseLevel(name string) (level slog.Level, ok bool) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "debug":
		return slog.LevelDebug, true
	case "info":
		return slog.LevelInfo, true
	case "warn", "warning":
		return slog.LevelWarn, true
	case "error":
		return slog.LevelError, true
	default:
		return 0, false
	}
}

// Gated like the rest: share and task names are the operator's own words. The
// 404 is deliberate — see SetAttachments.
func (s *Server) handleAttachments(w http.ResponseWriter, r *http.Request) {
	if s.attachmentsFn == nil {
		http.Error(w, "attachments unavailable", http.StatusNotFound)
		return
	}
	sweep, err := s.attachmentsFn()
	if err != nil {
		// No sweep has answered yet. Distinct from the 404: the route exists. The
		// body is the error text, which core reads to tell pending from failed.
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	if sweep.Datasets == nil {
		sweep.Datasets = []attachments.Fact{}
	}
	if sweep.Swept == nil {
		sweep.Swept = []string{}
	}
	writeJSON(w, sweep)
}

// Gated for the same reason as attachments: task names and cron commands are
// the operator's own words.
func (s *Server) handleSchedules(w http.ResponseWriter, r *http.Request) {
	if s.schedulesFn == nil {
		http.Error(w, "schedules unavailable", http.StatusNotFound)
		return
	}
	registry, ok := s.schedulesFn()
	if !ok {
		http.Error(w, "schedules not read yet", http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, registry)
}

// ?prefix=<tag prefix>. A transport that cannot answer is a 503, never an empty
// list: core would read an empty list as "the entries were removed".
func (s *Server) handleTagged(w http.ResponseWriter, r *http.Request) {
	if s.taggedFn == nil {
		http.Error(w, "tagged entries unavailable", http.StatusNotFound)
		return
	}
	entries, err := s.taggedFn(r.Context(), r.URL.Query().Get("prefix"))
	switch {
	case errors.Is(err, platform.ErrBadPrefix):
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	case err != nil:
		s.log.Debug("tagged entries not read", "err", err)
		http.Error(w, "tagged entries not readable", http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, entries)
}

// ?since=<unix seconds>, defaulting to the last hour.
func (s *Server) handleJobs(w http.ResponseWriter, r *http.Request) {
	if s.jobsFn == nil {
		http.Error(w, "jobs unavailable", http.StatusNotFound)
		return
	}
	since := time.Now().Add(-time.Hour)
	if raw := r.URL.Query().Get("since"); raw != "" {
		secs, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			http.Error(w, "invalid since", http.StatusBadRequest)
			return
		}
		since = time.Unix(secs, 0)
	}
	found, ok := s.jobsFn(since)
	if !ok {
		http.Error(w, "jobs not read yet", http.StatusServiceUnavailable)
		return
	}
	writeJSON(w, map[string]any{"jobs": found})
}
