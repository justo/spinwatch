package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/discovery"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
)

// firstDiscoveryTimeout bounds startup, not discovery: the source keeps
// refreshing either way, so a probe that comes up before middlewared learns its
// pools a few seconds later rather than never.
const firstDiscoveryTimeout = 15 * time.Second

// awaitFirstDiscovery lets the platform answer before the probe reports what it
// can see, and records the monitored_devices check either way.
//
// Unlike the blkid run this replaced, an empty result here is rarely permanent
// — so the log says which of the two it is, because "no drives yet" and "this
// NAS has no pools" send an operator to opposite places.
func awaitFirstDiscovery(ctx context.Context, src *discovery.Source, report *preflight.Report,
	allowlist []string, log *slog.Logger,
) {
	if !report.OK {
		return
	}
	if !src.WaitForFirst(ctx, firstDiscoveryTimeout) {
		log.Warn("no pool topology yet — middlewared has not answered disk.query; drives appear once it does",
			"err", src.Status().Error)
	}
	if len(src.Pools()) == 0 && len(allowlist) == 0 {
		report.Add(preflight.NoMonitoredDevicesCheck(src.Status().Error != ""))
		return
	}
	log.Info("pool discovery complete", "pools", src.Names(),
		"member_devices", len(src.Pools()), "datasets", len(src.Datasets()))
}
