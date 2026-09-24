package main

import (
	"context"
	"log/slog"
	"slices"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/discovery"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
)

// Core replays a UI-installed key on its next tick (30s by default) and calls an
// unreported drive missing after 150s (presence.ts): the grace sits between.
const discoveryGrace = 90 * time.Second

type verdictSink interface{ SetPreflight(preflight.Report) }

// superviseDiscovery holds a failing monitored_devices check while there are no
// pool members, and withdraws it when they appear — no restart either way.
func superviseDiscovery(ctx context.Context, src *discovery.Source, srv verdictSink,
	report preflight.Report, grace time.Duration, log *slog.Logger,
) {
	select {
	case <-ctx.Done():
		return
	case <-src.Discovered():
	case <-time.After(grace):
	}

	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	degraded := false
	for {
		members := len(src.Pools()) > 0
		switch {
		case !members && !degraded:
			check := preflight.NoMonitoredDevicesCheck(src.Status().LastRefresh.IsZero())
			failing := report
			failing.Checks = slices.Clone(report.Checks)
			failing.Add(check)
			srv.SetPreflight(failing)
			log.Error("no monitored devices — functional endpoints return 503 until pool members appear",
				"detail", check.Detail, "discovery_error", src.Status().Error)
			degraded = true
		case members && degraded:
			srv.SetPreflight(report)
			log.Info("pool members found — leaving diagnostic mode", "pools", src.Names())
			degraded = false
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// discoveredYet is the server's readiness gate: before the first answer the
// layout is unknown, not empty.
func discoveredYet(src *discovery.Source) func() bool {
	return func() bool {
		select {
		case <-src.Discovered():
			return true
		default:
			return false
		}
	}
}
