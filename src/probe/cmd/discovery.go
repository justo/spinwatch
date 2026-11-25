package main

import (
	"context"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/discovery"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
)

// Core replays a UI-installed key on its next tick (30s by default) and calls an
// unreported drive missing after 150s (presence.ts): the grace sits between.
const discoveryGrace = 90 * time.Second

type verdictSink interface{ SetPreflight(preflight.Report) }

// superviseDiscovery holds a failing monitored_devices check while there are no
// pool members, and withdraws it when they appear — no restart either way.
func superviseDiscovery(ctx context.Context, src *discovery.Source, platformState func() platform.State,
	srv verdictSink, report preflight.Report, grace time.Duration, log *slog.Logger,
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
	var shown string
	for {
		members := len(src.Pools()) > 0
		switch {
		case !members:
			check := preflight.NoMonitoredDevicesCheck(discoveryCause(src, platformState))
			if degraded && check.Detail == shown {
				break
			}
			failing := report
			failing.Checks = slices.Clone(report.Checks)
			failing.Add(check)
			srv.SetPreflight(failing)
			log.Error("no monitored devices — functional endpoints return 503 until pool members appear",
				"detail", check.Detail, "discovery_error", src.Status().Error)
			degraded, shown = true, check.Detail
		case degraded:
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

// The state moves between unreachable and rejected while degraded, so the
// remedy is re-derived each tick rather than fixed at the moment of degrading.
func discoveryCause(src *discovery.Source, platformState func() platform.State) preflight.DiscoveryCause {
	if !src.Status().LastRefresh.IsZero() {
		return preflight.DiscoveryEmpty
	}
	switch platformState() {
	case platform.StateConnecting, platform.StateUnreachable:
		return preflight.DiscoveryUnanswered
	}
	return preflight.DiscoveryRejected
}

// warmedAfter is the server's readiness gate: discovery has answered and each pool
// has had one zpool status read, so the first /drives knows its idle spares (#380).
func warmedAfter(ctx context.Context, src *discovery.Source, read func(pool string)) func() bool {
	warm := make(chan struct{})
	go func() {
		select {
		case <-src.Discovered():
		case <-ctx.Done():
			return
		}
		var reads sync.WaitGroup
		for _, pool := range src.Names() {
			reads.Go(func() { read(pool) })
		}
		reads.Wait()
		close(warm)
	}()
	return func() bool {
		select {
		case <-warm:
			return true
		default:
			return false
		}
	}
}
