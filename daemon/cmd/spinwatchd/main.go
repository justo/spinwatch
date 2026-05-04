package main

import (
	"bufio"
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/justo/spinwatch/internal/discover"
	"github.com/justo/spinwatch/internal/ingest"
	"github.com/justo/spinwatch/internal/poller"
	"github.com/justo/spinwatch/internal/sidecar"
)

func main() {
	log := newLogger()
	log.Info("spinwatchd starting")

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()

	// CSV mode: write every poll to per-drive CSV files, no web server needed.
	if csvDir := os.Getenv("CSV_DIR"); csvDir != "" {
		runCSVMode(ctx, csvDir, pollInterval(envInt("POLL_INTERVAL_SECONDS", 0)), log)
		log.Info("spinwatchd stopped")
		return
	}

	ingestURL := os.Getenv("INGEST_URL")
	if ingestURL == "" {
		log.Error("INGEST_URL not set (set INGEST_URL for daemon mode, or CSV_DIR for capture mode)")
		os.Exit(1)
	}
	client := ingest.New(ingestURL, os.Getenv("INGEST_SECRET"))

	// Resolve sidecar socket paths.
	smartctlSocket := os.Getenv("SMARTCTL_SOCKET")
	if smartctlSocket == "" {
		smartctlSocket = "/run/spinwatch/smartctl.sock"
	}
	fatraceSocket := os.Getenv("FATRACE_SOCKET")
	if fatraceSocket == "" {
		fatraceSocket = "/run/spinwatch/fatrace.sock"
	}

	smartctlClient := sidecar.NewSmartctlClient(smartctlSocket)
	fatraceClient := sidecar.NewFatraceClient(fatraceSocket)

	// Wait for smartctl-sidecar to be ready, then fetch config from web server.
	pollSmartctlSidecarReady(ctx, smartctlClient, log)
	if ctx.Err() != nil {
		log.Info("shutdown during startup")
		return
	}

	// Wait for web server to be ready, then fetch config.
	cfg := pollConfigWithRetry(ctx, client, log)
	if ctx.Err() != nil {
		log.Info("shutdown during startup")
		return
	}

	// Watched devices: from config if set, otherwise auto-discover spinning disks.
	devices := cfg.WatchedDevices
	if len(devices) == 0 {
		var err error
		devices, err = discover.RotationalDevices()
		if err != nil || len(devices) == 0 {
			log.Error("no spinning devices found", "err", err)
			os.Exit(1)
		}
	}
	log.Info("watching devices", "count", len(devices), "devices", devices)

	// Collect pool map from smartctl-sidecar.
	poolMap, err := smartctlClient.Pools(ctx)
	if err != nil {
		log.Warn("pool discovery failed", "err", err)
		poolMap = map[string]string{}
	}
	log.Info("pool discovery", "map", poolMap)

	// Collect drive identity from smartctl-sidecar and POST inventory.
	var diskRecords []ingest.DiskRecord
	for _, dev := range devices {
		info, _ := smartctlClient.Inventory(ctx, dev)
		p := poolMap[dev]
		diskRecords = append(diskRecords, ingest.DiskRecord{
			Device: dev,
			Pool:   p,
			Model:  info.Model,
			Serial: info.Serial,
		})
		log.Info("disk", "device", dev, "model", info.Model, "serial", info.Serial, "pool", p)
	}
	if err := client.PostDisks(diskRecords); err != nil {
		log.Warn("POST /ingest/disks failed", "err", err)
	}

	// Discover paths to pass to the fatrace sidecar for wake attribution queries.
	// Priority: FATRACE_PATHS env override → sidecar /health watch_paths → /proc/mounts ZFS scan.
	// The sidecar /health route is preferred because the daemon container has no ZFS paths
	// in its own mount namespace — /proc/mounts only reflects what is mounted in the container.
	var mountPaths []string
	if override := os.Getenv("FATRACE_PATHS"); override != "" {
		mountPaths = strings.Split(override, ":")
		log.Info("fatrace paths (FATRACE_PATHS override)", "paths", mountPaths)
	} else if h, err := fatraceClient.Health(ctx); err == nil && h != nil && len(h.WatchPaths) > 0 {
		mountPaths = h.WatchPaths
		log.Info("fatrace paths (from sidecar /health)", "paths", mountPaths)
	} else {
		mountPaths = zfsMountPoints(uniquePools(poolMap))
		log.Info("fatrace paths (auto-detected from /proc/mounts)", "paths", mountPaths)
	}
	if len(mountPaths) == 0 {
		log.Warn("no fatrace paths found — wake attribution disabled; set FATRACE_PATHS env to override")
	}

	attrWindow := time.Duration(cfg.AttributionWindowSeconds) * time.Second
	if attrWindow == 0 {
		attrWindow = 30 * time.Second
	}

	// One goroutine per device. All send to a single shared channel.
	// POLL_INTERVAL_SECONDS env overrides the server-provided value.
	interval := pollInterval(envInt("POLL_INTERVAL_SECONDS", cfg.PollIntervalSeconds))
	transitions := make(chan poller.Transition, len(devices)*4)
	for _, dev := range devices {
		p := poller.New(dev, interval, smartctlClient.SmartctlFn(), log, transitions)
		go p.Run(ctx)
	}
	log.Info("pollers running", "interval", interval)

	// Forward transitions to the web server.
	go drainTransitions(ctx, transitions, client, fatraceClient, poolMap, mountPaths, attrWindow, cfg.FatraceEnabled, log)

	// Heartbeat: uses a separate, shorter interval so the dashboard shows liveness
	// without inflating the poll frequency. Defaults to 5s; configurable via DB.
	// fatracePingPaths is nil when fatrace is disabled so the web server can
	// distinguish "disabled" from "enabled but no pools found".
	var fatracePingPaths []string
	if cfg.FatraceEnabled {
		fatracePingPaths = mountPaths
	}
	pingInterval := pollInterval(cfg.PingIntervalSeconds)
	go pingLoop(ctx, client, pingInterval, fatracePingPaths, log)

	<-ctx.Done()
	log.Info("spinwatchd stopped")
}

func drainTransitions(
	ctx context.Context,
	ch <-chan poller.Transition,
	client *ingest.Client,
	fatraceClient *sidecar.FatraceClient,
	poolMap map[string]string,
	mountPaths []string,
	attrWindow time.Duration,
	fatraceEnabled bool,
	log *slog.Logger,
) {
	for {
		select {
		case <-ctx.Done():
			return
		case tr := <-ch:
			log.Info("state change", "device", tr.Device, "from", tr.From, "to", tr.To)
			if err := client.PostState(ingest.StatePayload{
				Device:   tr.Device,
				RawState: tr.To,
				TS:       tr.At.Unix(),
			}); err != nil {
				log.Warn("POST /ingest/state failed", "device", tr.Device, "err", err)
			}

			// Post a wake event whenever a drive transitions out of sleep/standby.
			if isSleep(tr.From) {
				var attrs []ingest.WakeAttribution
				if fatraceEnabled {
					attrs = buildAttributions(ctx, fatraceClient, tr.At, attrWindow, mountPaths, poolMap[tr.Device], log)
				}
				log.Info("drive woke",
					"device", tr.Device,
					"attributions", len(attrs),
				)
				if err := client.PostWake(ingest.WakePayload{
					Device:       tr.Device,
					WokenAt:      tr.At.Unix(),
					Attributions: attrs,
				}); err != nil {
					log.Warn("POST /ingest/wake failed", "device", tr.Device, "err", err)
				}
			}
		}
	}
}

func pingLoop(ctx context.Context, client *ingest.Client, interval time.Duration, fatracePaths []string, log *slog.Logger) {
	ping := func() {
		if err := client.Ping(fatracePaths); err != nil {
			log.Warn("ping failed", "err", err)
		}
	}
	ping()
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			ping()
		}
	}
}

// isSleep reports whether a raw power state string indicates a fully spun-down drive.
func isSleep(state string) bool {
	up := strings.ToUpper(state)
	return strings.HasPrefix(up, "STANDBY") || up == "SLEEP"
}

// uniquePools returns the distinct non-empty pool names from a device→pool map.
func uniquePools(poolMap map[string]string) []string {
	seen := make(map[string]bool)
	var names []string
	for _, p := range poolMap {
		if p != "" && !seen[p] {
			seen[p] = true
			names = append(names, p)
		}
	}
	return names
}

// zfsMountPoints returns the ZFS mount points for the given pool names.
// It reads /proc/mounts, which works correctly when the ZFS pool paths are
// bind-mounted into the container (the recommended deployment pattern).
func zfsMountPoints(pools []string) []string {
	if len(pools) == 0 {
		return nil
	}
	f, err := os.Open("/proc/mounts")
	if err != nil {
		return nil
	}
	defer f.Close()

	known := make(map[string]bool, len(pools))
	for _, p := range pools {
		known[p] = true
	}

	var mounts []string
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 3 {
			continue
		}
		device, mountpoint, fstype := fields[0], fields[1], fields[2]
		if fstype != "zfs" {
			continue
		}
		// Only the pool root dataset (device has no '/') — skip sub-datasets.
		if strings.Contains(device, "/") {
			continue
		}
		if known[device] {
			mounts = append(mounts, mountpoint)
		}
	}
	return mounts
}

// buildAttributions queries the fatrace-sidecar around the wake time, groups write
// events by (process, container), and returns one WakeAttribution per group.
// Returns nil when fatrace sidecar is unavailable or no events match.
func buildAttributions(
	ctx context.Context,
	fatraceClient *sidecar.FatraceClient,
	wakeAt time.Time,
	window time.Duration,
	mountPaths []string,
	pool string,
	log *slog.Logger,
) []ingest.WakeAttribution {
	if len(mountPaths) == 0 {
		return nil
	}

	windowSeconds := int(window.Seconds())
	if windowSeconds <= 0 {
		windowSeconds = 30
	}

	queryCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	events, err := fatraceClient.Query(queryCtx, wakeAt, windowSeconds, mountPaths)
	if err != nil {
		log.Warn("fatrace-sidecar query failed", "err", err)
		return nil
	}
	if events == nil {
		log.Warn("fatrace-sidecar unavailable — attribution skipped")
		return nil
	}
	if len(events) == 0 {
		return nil
	}

	type key struct{ process, containerID, containerName string }
	type entry struct {
		pid        int
		writeCount int
		first      time.Time
		last       time.Time
	}
	agg := make(map[key]*entry)

	for _, e := range events {
		k := key{e.Process, e.ContainerID, e.ContainerName}
		if agg[k] == nil {
			agg[k] = &entry{pid: e.PID, first: e.At, last: e.At}
		}
		a := agg[k]
		a.writeCount++
		if e.At.Before(a.first) {
			a.first = e.At
		}
		if e.At.After(a.last) {
			a.last = e.At
		}
	}

	attrs := make([]ingest.WakeAttribution, 0, len(agg))
	for k, a := range agg {
		attrs = append(attrs, ingest.WakeAttribution{
			ProcessName:   k.process,
			ContainerID:   k.containerID,
			ContainerName: k.containerName,
			PID:           a.pid,
			Pool:          pool,
			WriteCount:    a.writeCount,
			FirstWriteAt:  a.first.Unix(),
			LastWriteAt:   a.last.Unix(),
			Confidence:    attributionConfidence(a.last, wakeAt, window),
		})
	}
	return attrs
}

// attributionConfidence rates how likely a process caused a wake based on
// when its last write occurred relative to the wake time.
func attributionConfidence(lastWrite, wakeAt time.Time, window time.Duration) string {
	delta := wakeAt.Sub(lastWrite) // positive = write was before wake
	switch {
	case delta >= 0 && delta <= 2*time.Second:
		return "high" // last write ≤2s before wake — very likely cause
	case delta > 2*time.Second && delta <= window:
		return "medium" // write within window but earlier
	case delta < 0:
		return "low" // write was after wake — likely a response to spinup
	default:
		return "unknown"
	}
}

// pollSmartctlSidecarReady blocks until the smartctl-sidecar's /pools endpoint
// responds successfully, using exponential backoff. Returns immediately if ctx
// is cancelled.
func pollSmartctlSidecarReady(ctx context.Context, client *sidecar.SmartctlClient, log *slog.Logger) {
	backoff := time.Second
	for {
		_, err := client.Pools(ctx)
		if err == nil {
			log.Info("smartctl-sidecar is ready")
			return
		}
		log.Warn("waiting for smartctl-sidecar", "err", err, "retry_in", backoff)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}

// pollConfigWithRetry blocks until /ingest/config responds, using exponential
// backoff. Returns a default config if context is cancelled during retry.
func pollConfigWithRetry(ctx context.Context, client *ingest.Client, log *slog.Logger) *ingest.ConfigResponse {
	backoff := time.Second
	for {
		cfg, err := client.GetConfig()
		if err == nil {
			log.Info("config loaded", "poll_interval_seconds", cfg.PollIntervalSeconds,
				"watched_devices", cfg.WatchedDevices)
			return cfg
		}
		log.Warn("waiting for web server", "err", err, "retry_in", backoff)
		select {
		case <-ctx.Done():
			return &ingest.ConfigResponse{PollIntervalSeconds: 30, PingIntervalSeconds: 5}
		case <-time.After(backoff):
		}
		if backoff < 30*time.Second {
			backoff *= 2
		}
	}
}

func pollInterval(seconds int) time.Duration {
	if seconds > 0 {
		return time.Duration(seconds) * time.Second
	}
	return 30 * time.Second
}

// envInt reads an integer env var, returning fallback if unset or unparseable.
func envInt(key string, fallback int) int {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	n := 0
	fmt.Sscanf(v, "%d", &n)
	if n <= 0 {
		return fallback
	}
	return n
}

func newLogger() *slog.Logger {
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
}
