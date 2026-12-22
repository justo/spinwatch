package server

import (
	"net/http"
	"net/url"
	"strconv"
	"time"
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
