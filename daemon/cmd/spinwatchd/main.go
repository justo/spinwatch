package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/justo/spinwatch/internal/discover"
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
	go drainTransitions(ctx, transitions, client, log)

	// Heartbeat: uses a separate, shorter interval so the dashboard shows liveness
	// without inflating the poll frequency. Defaults to 5s; configurable via DB.
	pingInterval := pollInterval(cfg.PingIntervalSeconds)
	go pingLoop(ctx, client, pingInterval, log)

	<-ctx.Done()
	log.Info("spinwatchd stopped")
}

func drainTransitions(ctx context.Context, ch <-chan poller.Transition, client *ingest.Client, log *slog.Logger) {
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
		}
	}
}

func pingLoop(ctx context.Context, client *ingest.Client, interval time.Duration, log *slog.Logger) {
	ping := func() {
		if err := client.Ping(); err != nil {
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
