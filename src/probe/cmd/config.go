package main

import (
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

const (
	defaultBufferCapacity = 10000
	defaultThrottleWindow = 5 * time.Second
)

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

// samplersEnabled reads the live-validation gate (#271). Exactly "1" — not
// "true", not any non-empty value — so a stray export cannot open it.
func samplersEnabled() bool { return os.Getenv("SPINWATCH_SAMPLERS") == "1" }

func bufferCapacity() int {
	if raw := os.Getenv("EVENT_BUFFER_CAPACITY"); raw != "" {
		if capacity, err := strconv.Atoi(raw); err == nil && capacity > 0 {
			return capacity
		}
	}
	return defaultBufferCapacity
}

// parseDevices splits the DEVICES allowlist. configured is every entry as
// written, for preflight to report on; usable is the subset the probe can
// actually hand to a host binary. A malformed entry is dropped rather than
// fatal — a container crash-looping on a typo'd env var is harder to diagnose
// than a probe that boots and shows you the typo.
func parseDevices(devices string) (configured, usable []string) {
	if devices == "" {
		return nil, nil
	}
	for _, entry := range strings.Split(devices, ",") {
		entry = strings.TrimSpace(entry)
		if entry == "" {
			continue
		}
		configured = append(configured, entry)
		if err := hostcmd.ValidateDevice(entry); err == nil {
			usable = append(usable, entry)
		}
	}
	return configured, usable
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
