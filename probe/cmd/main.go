package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"

	"github.com/justo/spinwatch/probe/internal/drives"
	"github.com/justo/spinwatch/probe/internal/events"
	"github.com/justo/spinwatch/probe/internal/events/attribution"
	"github.com/justo/spinwatch/probe/internal/events/capture"
	"github.com/justo/spinwatch/probe/internal/server"
)

func main() {
	log := newLogger()
	log.Info("probe starting")

	socketPath := envOr("SOCKET_PATH", "/run/spinwatch/probe.sock")
	debugPort := os.Getenv("DEBUG_PORT")
	apiKey := os.Getenv("API_KEY")

	bufCap := 10000
	if s := os.Getenv("EVENT_BUFFER_CAPACITY"); s != "" {
		if n, err := strconv.Atoi(s); err == nil && n > 0 {
			bufCap = n
		}
	}

	var allowlist []string
	if s := os.Getenv("DEVICES"); s != "" {
		for _, d := range strings.Split(s, ",") {
			if d = strings.TrimSpace(d); d != "" {
				allowlist = append(allowlist, d)
			}
		}
	}

	watchPaths := drives.DiscoverWatchPaths()
	if len(watchPaths) == 0 {
		log.Warn("no ZFS watch paths discovered — event attribution will be empty")
	} else {
		log.Info("discovered watch paths", "count", len(watchPaths), "paths", watchPaths)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()

	dockerSocket := envOr("DOCKER_SOCKET", "/var/run/docker.sock")
	var resolver attribution.NameResolver
	if _, err := os.Stat(dockerSocket); err == nil {
		resolver = attribution.NewResolver(dockerSocket)
		log.Info("container name resolution enabled", "socket", dockerSocket)
	} else {
		log.Info("container name resolution disabled — docker socket not found", "socket", dockerSocket)
	}

	buf := events.NewBuffer(bufCap)
	attributor := attribution.NewAttributor(resolver)
	runner := capture.NewRunner(buf, watchPaths, attributor, log)

	go func() {
		if err := runner.Run(ctx); err != nil && ctx.Err() == nil {
			log.Warn("event capture exited unexpectedly", "err", err)
		}
	}()

	srv := server.New(
		buf,
		func() []string { return watchPaths },
		allowlist,
		drives.State,
		drives.Inventory,
		drives.Standby,
		drives.DiscoverPools,
		apiKey,
		debugPort,
		log,
	)

	if err := srv.ListenAndServe(ctx, socketPath); err != nil {
		log.Error("server error", "err", err)
		os.Exit(1)
	}

	log.Info("probe stopped")
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func newLogger() *slog.Logger {
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
}
