// spinwatch-devtools serves the live-validation samplers (#271) over a Unix
// socket. It ships in the probe image but is a different binary with a
// different entrypoint, started only by infra/docker-compose.devtools.yml.
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/justo/spinwatch/src/devtools/internal/server"
)

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func main() {
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	socket := envOr("SOCKET_PATH", "/run/spinwatch/devtools.sock")
	root := envOr("SAMPLER_ROOT", server.DefaultSamplerRoot)

	log.Info("spinwatch-devtools starting", "socket", socket, "samplers", root)
	if err := server.New(root, log).ListenAndServe(ctx, socket); err != nil {
		log.Error("server error", "err", err)
		os.Exit(1)
	}
}
