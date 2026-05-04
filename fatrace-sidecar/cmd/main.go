package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"github.com/justo/spinwatch/fatrace-sidecar/internal/docker"
	"github.com/justo/spinwatch/fatrace-sidecar/internal/fatrace"
	"github.com/justo/spinwatch/fatrace-sidecar/internal/server"
)

func main() {
	log := newLogger()
	log.Info("fatrace-sidecar starting")

	watchPathsEnv := os.Getenv("WATCH_PATHS")
	if watchPathsEnv == "" {
		log.Error("WATCH_PATHS is required (colon-separated list of paths to watch)")
		os.Exit(1)
	}
	watchPaths := strings.Split(watchPathsEnv, ":")

	socketPath := os.Getenv("SOCKET_PATH")
	if socketPath == "" {
		socketPath = "/run/spinwatch/fatrace.sock"
	}

	debugPort := os.Getenv("DEBUG_PORT")

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()

	dockerSocket := os.Getenv("DOCKER_SOCKET")
	if dockerSocket == "" {
		dockerSocket = "/var/run/docker.sock"
	}
	var resolver fatrace.NameResolver
	if _, err := os.Stat(dockerSocket); err == nil {
		resolver = docker.NewResolver(dockerSocket)
		log.Info("container name resolution enabled", "socket", dockerSocket)
	} else {
		log.Info("container name resolution disabled — docker socket not found", "socket", dockerSocket)
	}

	buf := fatrace.NewBuffer(8192)
	runner := fatrace.NewRunner(buf, watchPaths, resolver, log)

	go func() {
		if err := runner.Run(ctx); err != nil && ctx.Err() == nil {
			log.Warn("fatrace runner exited", "err", err)
		}
	}()

	var srv *server.Server
	if debugPort != "" {
		srv = server.NewWithDebug(buf, watchPaths, debugPort, log)
	} else {
		srv = server.New(buf, watchPaths, log)
	}

	if err := srv.ListenAndServe(ctx, socketPath); err != nil {
		log.Error("server error", "err", err)
		os.Exit(1)
	}

	log.Info("fatrace-sidecar stopped")
}

func newLogger() *slog.Logger {
	level := slog.LevelInfo
	if os.Getenv("LOG_LEVEL") == "debug" {
		level = slog.LevelDebug
	}
	return slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: level}))
}
