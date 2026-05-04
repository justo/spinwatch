package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/justo/spinwatch/smartctl-sidecar/internal/pool"
	"github.com/justo/spinwatch/smartctl-sidecar/internal/server"
	"github.com/justo/spinwatch/smartctl-sidecar/internal/smartctl"
)

func main() {
	log := newLogger()
	log.Info("smartctl-sidecar starting")

	socketPath := os.Getenv("SOCKET_PATH")
	if socketPath == "" {
		socketPath = "/run/spinwatch/smartctl.sock"
	}

	// Optional device allowlist (comma-separated, e.g. "/dev/sda,/dev/sdb").
	var devices []string
	if devEnv := os.Getenv("DEVICES"); devEnv != "" {
		for _, d := range strings.Split(devEnv, ",") {
			d = strings.TrimSpace(d)
			if d != "" {
				devices = append(devices, d)
			}
		}
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()

	srv := server.New(devices, smartctl.State, smartctl.Inventory, pool.DiscoverPools, smartctl.Standby, log)

	if err := srv.ListenAndServe(ctx, socketPath); err != nil {
		log.Error("server error", "err", err)
		os.Exit(1)
	}

	log.Info("smartctl-sidecar stopped")
}

func newLogger() *slog.Logger {
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
}
