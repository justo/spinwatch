package server

import (
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events"
)

const (
	maxWindowSeconds     = 300
	defaultWindowSeconds = 30
)

// parseWindow reads woken_at (required) and window_seconds (optional) — the
// query params shared by every wake-window endpoint. On error it writes a 400
// and returns ok=false.
func parseWindow(w http.ResponseWriter, query url.Values) (wokenAtUnix int64, windowSeconds int, ok bool) {
	wokenAtUnix, err := strconv.ParseInt(query.Get("woken_at"), 10, 64)
	if err != nil {
		http.Error(w, "invalid woken_at", http.StatusBadRequest)
		return 0, 0, false
	}
	windowSeconds = defaultWindowSeconds
	if raw := query.Get("window_seconds"); raw != "" {
		requested, err := strconv.Atoi(raw)
		if err != nil {
			http.Error(w, "invalid window_seconds", http.StatusBadRequest)
			return 0, 0, false
		}
		windowSeconds = requested
	}
	if windowSeconds <= 0 {
		windowSeconds = defaultWindowSeconds
	}
	return wokenAtUnix, min(windowSeconds, maxWindowSeconds), true
}

// windowBounds expands a wake time into the ± window the sensor endpoints query.
func windowBounds(wokenAtUnix int64, windowSeconds int) (from, to time.Time) {
	wokenAt := time.Unix(wokenAtUnix, 0)
	window := time.Duration(windowSeconds) * time.Second
	return wokenAt.Add(-window), wokenAt.Add(window)
}

func (s *Server) handleEventsQuery(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()

	wokenAtUnix, windowSeconds, ok := parseWindow(w, query)
	if !ok {
		return
	}
	paths := query["paths"]
	if !s.pathsAreWatched(w, paths) {
		return
	}

	wokenAt := time.Unix(wokenAtUnix, 0)
	matched := s.buf.Query(wokenAt, time.Duration(windowSeconds)*time.Second, paths)

	s.log.Info("wake attribution query", "woken_at", wokenAt, "window_seconds", windowSeconds,
		"paths", paths, "events_found", len(matched))
	s.logAttributions(matched)

	writeJSON(w, matched)
}

// handleEventsDrain returns buffered events with seq greater than since_seq,
// oldest first, for wake-independent continuous attribution. Unlike
// /events/query it is decoupled from any wake time: the caller advances the
// returned next_seq cursor each tick, so events are read exactly once with no
// window-boundary gaps or double-counts.
func (s *Server) handleEventsDrain(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()

	var sinceSeq uint64
	if raw := query.Get("since_seq"); raw != "" {
		parsed, err := strconv.ParseUint(raw, 10, 64)
		if err != nil {
			http.Error(w, "invalid since_seq", http.StatusBadRequest)
			return
		}
		sinceSeq = parsed
	}

	paths := query["paths"]
	if !s.pathsAreWatched(w, paths) {
		return
	}

	drained, nextSeq := s.buf.Drain(sinceSeq, paths)
	s.log.Debug("events drain", "since_seq", sinceSeq, "next_seq", nextSeq,
		"events", len(drained), "dropped", s.buf.Dropped())

	writeJSON(w, map[string]any{
		"events":    drained,
		"next_seq":  nextSeq,
		"dropped":   s.buf.Dropped(),
		"overflows": s.buf.Overflows(),
	})
}

// pathsAreWatched writes a 403 and returns false if any requested path falls
// outside the watch list. An empty watch list permits everything.
func (s *Server) pathsAreWatched(w http.ResponseWriter, paths []string) bool {
	watchPaths := s.watchPathsFn()
	if len(watchPaths) == 0 {
		return true
	}
	for _, path := range paths {
		if !isAllowedPath(path, watchPaths) {
			http.Error(w, "path not in watch list", http.StatusForbidden)
			return false
		}
	}
	return true
}

func isAllowedPath(path string, watchPaths []string) bool {
	for _, watchPath := range watchPaths {
		if path == watchPath || strings.HasPrefix(path, watchPath+"/") {
			return true
		}
	}
	return false
}

// logAttributions rolls matched events up by attribution identity rather than
// logging one line each: a single query can match thousands of buffered events
// that collapse to a handful of distinct (process, pid, container) tuples. Full
// per-event detail stays available at DEBUG.
func (s *Server) logAttributions(matched []events.Event) {
	const topN = 5

	if len(matched) == 0 {
		return
	}
	type identity struct {
		process       string
		pid           int
		containerName string
	}
	countByIdentity := make(map[identity]int)
	for _, event := range matched {
		countByIdentity[identity{event.Process, event.PID, event.ContainerName}]++
	}
	identities := make([]identity, 0, len(countByIdentity))
	for id := range countByIdentity {
		identities = append(identities, id)
	}
	slices.SortFunc(identities, func(a, b identity) int {
		return countByIdentity[b] - countByIdentity[a]
	})

	busiest := make([]string, 0, min(topN, len(identities)))
	for _, id := range identities[:min(topN, len(identities))] {
		container := id.containerName
		if container == "" {
			container = "-"
		}
		busiest = append(busiest, fmt.Sprintf("%s/%d/%s=%d",
			id.process, id.pid, container, countByIdentity[id]))
	}
	s.log.Info("attribution summary", "events", len(matched),
		"distinct", len(identities), "top", busiest)

	for _, event := range matched {
		s.log.Debug("attributed event", "process", event.Process, "pid", event.PID,
			"container_id", event.ContainerID, "container_name", event.ContainerName,
			"path", event.Path, "at", event.At)
	}
}
