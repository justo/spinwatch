package main

import (
	"context"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/justo/spinwatch/probe/internal/drives"
	"github.com/justo/spinwatch/probe/internal/events"
	"github.com/justo/spinwatch/probe/internal/events/attribution"
	"github.com/justo/spinwatch/probe/internal/events/capture"
	"github.com/justo/spinwatch/probe/internal/journal"
	"github.com/justo/spinwatch/probe/internal/logfile"
	"github.com/justo/spinwatch/probe/internal/server"
	"github.com/justo/spinwatch/probe/internal/txg"
	"github.com/justo/spinwatch/probe/internal/zfs"
)

// sensor is anything that captures signals in the background until ctx is
// cancelled. Both the fanotify runner and the ZFS sensor satisfy it; adding a
// new detector is a new type plus one line in the sensors slice below.
type sensor interface {
	Name() string
	Run(ctx context.Context) error
}

func main() {
	logDir := envOr("LOG_DIR", "")
	log, logCloser, logLevel := newLogger(logDir)
	defer logCloser.Close()
	slog.SetDefault(log)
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

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()

	dockerSocket := envOr("DOCKER_SOCKET", "/var/run/docker.sock")
	var resolver attribution.NameResolver
	if _, err := os.Stat(dockerSocket); err == nil {
		resolver = attribution.NewResolver(dockerSocket, log)
		log.Info("container name resolution enabled", "socket", dockerSocket)
	} else {
		log.Info("container name resolution disabled — docker socket not found", "socket", dockerSocket)
	}

	// Pool topology is discovered exactly once, here. blkid raw-probes every
	// block device (~MBs of block reads per run), so it must never sit on a
	// poll path. Pool changes while the probe runs are unsupported: stale
	// state fails naturally (smartctl errors, dead watch paths) — restart the
	// app after changing pools.
	pools := drives.DiscoverPools()
	if len(pools) == 0 && len(allowlist) == 0 {
		log.Error("no ZFS member devices found at startup and no DEVICES allowlist set — restart the probe once pools are imported")
		logCloser.Close()
		os.Exit(1)
	}
	datasets := drives.DiscoverDatasets(pools)
	poolNames := drives.PoolNames(pools)
	log.Info("pool discovery complete (startup only)", "pools", poolNames, "member_devices", len(pools), "datasets", len(datasets))

	buf := events.NewBuffer(bufCap)
	attributor := attribution.NewAttributor(resolver)
	runner := capture.NewRunner(buf, datasets, attributor, log)

	zfsStore := zfs.NewActivityStore(0)
	zfsSensor := zfs.NewSensor(zfsStore, func() []string { return poolNames }, log)

	txgStore := txg.NewStore(0)
	txgSensor := txg.NewSensor(txgStore, func() []string { return poolNames }, log)

	// Journal correlation is queried on demand (no background sensor): the probe
	// reads its own PID once so its reads never attribute a wake to itself.
	selfPID := os.Getpid()
	journalQuery := func(lo, hi time.Time) ([]journal.Entry, error) {
		return journal.Query(selfPID, lo, hi)
	}

	for _, s := range []sensor{runner, zfsSensor, txgSensor} {
		s := s
		go func() {
			if err := s.Run(ctx); err != nil && ctx.Err() == nil {
				log.Warn("sensor exited unexpectedly", "sensor", s.Name(), "err", err)
			}
		}()
	}

	srv := server.New(
		buf,
		runner.WatchPaths,
		runner.MountTable,
		zfsStore.Query,
		txgStore.Query,
		journalQuery,
		allowlist,
		drives.State,
		drives.Inventory,
		drives.Standby,
		func() map[string]string { return pools },
		apiKey,
		debugPort,
		logLevel,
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

// newLogger builds the probe logger. The returned *slog.LevelVar backs the
// handler's level so it can be changed at runtime (see POST /loglevel) without
// a restart; LOG_LEVEL only sets the initial value.
func newLogger(logDir string) (*slog.Logger, io.Closer, *slog.LevelVar) {
	level := new(slog.LevelVar) // defaults to LevelInfo
	level.Set(slog.LevelDebug)
	if lvl, ok := server.ParseLevel(os.Getenv("LOG_LEVEL")); ok {
		level.Set(lvl)
	}
	opts := &slog.HandlerOptions{Level: level}

	if logDir == "" {
		return slog.New(slog.NewJSONHandler(os.Stdout, opts)), io.NopCloser(nil), level
	}

	logPath := filepath.Join(logDir, "probe.log")
	rw, err := logfile.Open(logPath, 5<<20, 3) // 5 MB per file, 3 backups
	if err != nil {
		l := slog.New(slog.NewJSONHandler(os.Stdout, opts))
		l.Warn("probe log file unavailable, logging to stdout only", "path", logPath, "err", err)
		return l, io.NopCloser(nil), level
	}

	w := io.MultiWriter(os.Stdout, rw)
	return slog.New(slog.NewJSONHandler(w, opts)), rw, level
}
