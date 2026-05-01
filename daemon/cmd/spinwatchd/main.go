package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/justo/spinwatch/internal/discover"
	"github.com/justo/spinwatch/internal/docker"
	"github.com/justo/spinwatch/internal/fatrace"
	"github.com/justo/spinwatch/internal/ingest"
	"github.com/justo/spinwatch/internal/inventory"
	"github.com/justo/spinwatch/internal/pool"
	"github.com/justo/spinwatch/internal/poller"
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

	// Collect drive identity from smartctl and POST inventory.
	poolMap := pool.DiscoverPools()
	log.Info("pool discovery", "map", poolMap)

	var diskRecords []ingest.DiskRecord
	for _, dev := range devices {
		info, _ := inventory.DefaultInventory(dev)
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

	// Discover ZFS mount points for fatrace path filtering.
	// FATRACE_PATHS can override auto-detection (colon-separated, e.g. "/artemis:/tank").
	var mountPaths []string
	if override := os.Getenv("FATRACE_PATHS"); override != "" {
		mountPaths = strings.Split(override, ":")
		log.Info("zfs mount points (from FATRACE_PATHS)", "paths", mountPaths)
	} else {
		mountPaths = zfsMountPoints(uniquePools(poolMap))
		log.Info("zfs mount points (auto-detected)", "paths", mountPaths)
	}

	// Start fatrace if enabled; buffer is nil when disabled (attribution is skipped).
	attrWindow := time.Duration(cfg.AttributionWindowSeconds) * time.Second
	var fatraceBuffer *fatrace.Buffer
	if cfg.FatraceEnabled {
		fatraceBuffer = fatrace.NewBuffer(4096)
		runner := fatrace.NewRunner(fatraceBuffer, mountPaths, log)
		go func() {
			if err := runner.Run(ctx); err != nil && ctx.Err() == nil {
				log.Warn("fatrace exited", "err", err)
			}
		}()
		log.Info("fatrace started", "window", attrWindow)
	} else {
		log.Info("fatrace disabled")
	}

	// Debug HTTP server: exposes buffer contents so operators can verify fatrace is working.
	// Enabled when DAEMON_DEBUG_PORT is set (e.g. "7072").
	if port := os.Getenv("DAEMON_DEBUG_PORT"); port != "" {
		go startDebugServer(port, fatraceBuffer, mountPaths, cfg.FatraceEnabled, log)
	}

	// One goroutine per device. All send to a single shared channel.
	// POLL_INTERVAL_SECONDS env overrides the server-provided value.
	interval := pollInterval(envInt("POLL_INTERVAL_SECONDS", cfg.PollIntervalSeconds))
	transitions := make(chan poller.Transition, len(devices)*4)
	for _, dev := range devices {
		p := poller.New(dev, interval, poller.DefaultSmartctl, log, transitions)
		go p.Run(ctx)
	}
	log.Info("pollers running", "interval", interval)

	// Forward transitions to the web server.
	go drainTransitions(ctx, transitions, client, fatraceBuffer, poolMap, mountPaths, attrWindow, log)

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

func drainTransitions(ctx context.Context, ch <-chan poller.Transition, client *ingest.Client,
	buf *fatrace.Buffer, poolMap map[string]string, mountPaths []string, attrWindow time.Duration, log *slog.Logger) {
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
				bufCount := 0
				if buf != nil {
					bufCount = buf.Count()
				}
				attrs := buildAttributions(buf, tr.At, attrWindow, mountPaths, poolMap[tr.Device])
				log.Info("drive woke",
					"device", tr.Device,
					"attributions", len(attrs),
					"fatrace_events_in_buffer", bufCount,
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

// buildAttributions queries the fatrace buffer around the wake time, groups write
// events by (process, container), and returns one WakeAttribution per group.
// Returns nil when fatrace is disabled (buf == nil) or no events match.
func buildAttributions(buf *fatrace.Buffer, wakeAt time.Time, window time.Duration, mountPaths []string, pool string) []ingest.WakeAttribution {
	if buf == nil {
		return nil
	}
	if len(mountPaths) == 0 {
		return nil
	}
	events := buf.Query(wakeAt, window, mountPaths)
	if len(events) == 0 {
		return nil
	}

	// Cache ContainerID lookups per PID to avoid repeated /proc reads.
	cidByPID := make(map[int]string)
	lookupCID := func(pid int) string {
		if id, ok := cidByPID[pid]; ok {
			return id
		}
		id := docker.ContainerID(pid)
		cidByPID[pid] = id
		return id
	}

	type key struct{ process, containerID string }
	type entry struct {
		pid        int
		writeCount int
		first      time.Time
		last       time.Time
	}
	agg := make(map[key]*entry)

	for _, e := range events {
		cid := lookupCID(e.PID)
		k := key{e.Process, cid}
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
			ProcessName:  k.process,
			ContainerID:  k.containerID,
			PID:          a.pid,
			Pool:         pool,
			WriteCount:   a.writeCount,
			FirstWriteAt: a.first.Unix(),
			LastWriteAt:  a.last.Unix(),
			Confidence:   attributionConfidence(a.last, wakeAt, window),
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
		return "high"   // last write ≤2s before wake — very likely cause
	case delta > 2*time.Second && delta <= window:
		return "medium" // write within window but earlier
	case delta < 0:
		return "low"    // write was after wake — likely a response to spinup
	default:
		return "unknown"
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

// startDebugServer exposes a read-only HTTP endpoint so operators can verify
// that fatrace is capturing events. Bind to ":<port>" — no auth needed since
// this only reads in-memory state and contains no secrets.
func startDebugServer(port string, buf *fatrace.Buffer, mountPaths []string, fatraceEnabled bool, log *slog.Logger) {
	mux := http.NewServeMux()
	mux.HandleFunc("/debug", func(w http.ResponseWriter, r *http.Request) {
		bufCount := 0
		var recent []fatrace.Event
		if buf != nil {
			bufCount = buf.Count()
			recent = buf.Recent(100)
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{
			"fatrace_enabled": fatraceEnabled,
			"buffer_count":    bufCount,
			"mount_paths":     mountPaths,
			"recent_events":   recent,
		})
	})
	srv := &http.Server{Addr: ":" + port, Handler: mux}
	log.Info("debug server listening", "port", port)
	if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
		log.Warn("debug server error", "err", err)
	}
}

func newLogger() *slog.Logger {
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
}
