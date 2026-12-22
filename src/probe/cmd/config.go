package main

import (
	"os"
	"time"
)

const defaultThrottleWindow = 5 * time.Second

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

// throttleWindow reads LOG_THROTTLE_WINDOW as a Go duration. Empty uses the
// default; a non-positive or unparseable value disables throttling.
func throttleWindow() time.Duration {
	raw := os.Getenv("LOG_THROTTLE_WINDOW")
	if raw == "" {
		return defaultThrottleWindow
	}
	window, err := time.ParseDuration(raw)
	if err != nil {
		return 0
	}
	return window
}
