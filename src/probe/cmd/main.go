package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/events/attribution"
	"github.com/justo/spinwatch/src/probe/internal/events/capture"
	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
	"github.com/justo/spinwatch/src/probe/internal/journal"
	"github.com/justo/spinwatch/src/probe/internal/logfile"
	"github.com/justo/spinwatch/src/probe/internal/logthrottle"
	"github.com/justo/spinwatch/src/probe/internal/placement"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
	"github.com/justo/spinwatch/src/probe/internal/server"
	"github.com/justo/spinwatch/src/probe/internal/txg"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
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

	// configured is every DEVICES entry as written; allowlist is the subset the
	// probe can actually use. Malformed entries are dropped rather than fatal —
	// preflight reports them, and a container crash-looping on a typo'd env var
	// is harder to diagnose than a probe that boots and shows you the typo.
	var configured, allowlist []string
	if s := os.Getenv("DEVICES"); s != "" {
		for _, d := range strings.Split(s, ",") {
			if d = strings.TrimSpace(d); d == "" {
				continue
			}
			configured = append(configured, d)
			if err := hostcmd.ValidateDevice(d); err == nil {
				allowlist = append(allowlist, d)
			}
		}
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer cancel()

	dockerSocket := envOr("DOCKER_SOCKET", "/var/run/docker.sock")
	var resolver attribution.ContainerResolver
	var dockerRootFn func() (string, error)
	if _, err := os.Stat(dockerSocket); err == nil {
		r := attribution.NewResolver(dockerSocket, log)
		resolver = r
		dockerRootFn = r.DataRoot
		log.Info("container resolution enabled", "socket", dockerSocket)
	} else {
		log.Info("container resolution disabled — docker socket not found", "socket", dockerSocket)
	}

	// Preflight runs before anything touches a disk. If a core dependency is
	// missing the probe boots into diagnostic mode instead: no discovery, no
	// sensors, functional endpoints return 503, and /health + /diagnostics stay
	// up so the UI can load and say why. Half-running produces empty results
	// indistinguishable from a genuinely idle NAS, which is the outcome this
	// exists to prevent.
	report := preflight.Run(preflight.HostDeps(configured, capture.Supported, pathExists))

	var (
		pools     map[string]string
		datasets  map[string]string
		poolNames []string
	)
	if report.OK {
		// Pool topology is discovered exactly once, here. blkid raw-probes
		// every block device (~MBs of block reads per run), so it must never
		// sit on a poll path. Pool changes while the probe runs are
		// unsupported: stale state fails naturally (smartctl errors, dead watch
		// paths) — restart the app after changing pools.
		var discoveryErr error
		pools, discoveryErr = drives.DiscoverPools()
		if discoveryErr != nil {
			// blkid could not be run at all. That is not "no pools found" — and
			// saying so would send the operator to check their ZFS import when
			// the real fault is the container profile or the host image.
			log.Error(hostFaultMessage(discoveryErr), "err", discoveryErr)
		}
		if len(pools) == 0 && len(allowlist) == 0 {
			report.Add(preflight.NoMonitoredDevicesCheck(discoveryErr != nil))
		} else {
			// Map stable device names (/dev/disk/by-id/…) onto the kernel names
			// blkid reports, so an allowlisted drive still carries its pool.
			drives.ResolveAllowlistPools(pools, allowlist)
			datasets = drives.DiscoverDatasets(pools)
			poolNames = drives.PoolNames(pools)
			log.Info("pool discovery complete (startup only)",
				"pools", poolNames, "member_devices", len(pools), "datasets", len(datasets))
		}
	}

	if report.OK {
		log.Info("preflight passed", "checks", len(report.Checks))
	} else {
		log.Error("preflight failed — starting in diagnostic mode; functional endpoints will "+
			"return 503 until these are fixed", "failed", report.Failures())
	}
	for _, c := range report.Checks {
		if c.Status != preflight.StatusOK {
			log.Warn("preflight check "+c.Status, "check", c.Name,
				"required", c.Required, "found", c.Found, "detail", c.Detail)
		}
	}

	buf := events.NewBuffer(bufCap)
	attributor := attribution.NewAttributor(resolver)

	// Dataset mounts, unlike pool topology, are cheap to re-derive: the runner
	// re-runs this on every mount change (#24). The pool map is the startup
	// one — no blkid here.
	var rediscoverDatasets func() map[string]string
	if len(pools) > 0 {
		rediscoverDatasets = func() map[string]string { return drives.DiscoverDatasets(pools) }
	}
	runner := capture.NewRunner(buf, datasets, rediscoverDatasets, attributor, log)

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

	// Sensors stay stopped in diagnostic mode. They would spin uselessly — every
	// sample calls a host command that preflight just proved is unavailable —
	// and flood the log with the failure we already reported once, clearly.
	if report.OK {
		for _, s := range []sensor{runner, zfsSensor, txgSensor} {
			s := s
			go func() {
				if err := s.Run(ctx); err != nil && ctx.Err() == nil {
					log.Warn("sensor exited unexpectedly", "sensor", s.Name(), "err", err)
				}
			}()
		}
	}

	// Runs regardless of preflight (#230), whose scope is host binaries: a
	// missing key is fixed through the API, so the transport has to be up in
	// diagnostic mode for an operator to fix it.
	middleware := platform.New(platform.Options{Config: platform.FromEnv(os.Getenv), Log: log})
	go func() {
		if err := middleware.Run(ctx); err != nil && ctx.Err() == nil {
			log.Warn("sensor exited unexpectedly", "sensor", middleware.Name(), "err", err)
		}
	}()

	// Placement facts read the runner's live mount table, so they follow pool
	// imports and exports without a restart.
	placements := placement.NewCollector(runner.MountTable, dockerRootFn, log)

	srv := server.New(server.Config{
		Buffer:      buf,
		WatchPaths:  runner.WatchPaths,
		MountTable:  runner.MountTable,
		ZFSActivity: zfsStore.Query,
		TxgActivity: txgStore.Query,
		Journal:     journalQuery,
		Allowlist:   allowlist,
		State:       drives.State,
		Inventory:   drives.Inventory,
		Standby:     drives.Standby,
		Pools:       func() map[string]string { return pools },
		PoolNames:   func() []string { return poolNames },
		PoolStatus:  zfs.PoolStatusFor,
		APIKey:      apiKey,
		DebugPort:   debugPort,
		LogLevel:    logLevel,
		Log:         log,
	})
	srv.SetPreflight(report)
	srv.SetPlacement(placements.Facts)
	srv.SetPlatform(middleware.Status, middleware.SetCredential)

	if err := srv.ListenAndServe(ctx, socketPath); err != nil {
		log.Error("server error", "err", err)
		os.Exit(1)
	}

	log.Info("probe stopped")
}

// pathExists reports whether a path is present, following symlinks — DEVICES
// entries are typically /dev/disk/by-id/… symlinks, and a dangling one is
// exactly the misconfiguration the devices check is looking for.
func pathExists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// hostFaultMessage turns a failed host command into an operator-facing
// diagnosis. The two deployment faults have opposite remediations, and neither
// of them is "your pools aren't imported" — which is what an unclassified
// discovery failure looks like if it is only ever reported as an empty result.
func hostFaultMessage(err error) string {
	switch {
	case errors.Is(err, hostcmd.ErrHostNamespace):
		return "cannot enter the host mount namespace — the probe needs pid:host and CAP_SYS_ADMIN " +
			"(see infra/docker-compose.yml); every host command will fail until that is fixed"
	case errors.Is(err, hostcmd.ErrHostBinaryNotFound):
		return "a host binary the probe depends on is missing — the host must provide " +
			"blkid, zfs, zpool, hdparm and journalctl (only smartctl ships in the image)"
	default:
		return "pool discovery failed"
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// newLogger builds the probe logger. The returned *slog.LevelVar backs the
// handler's level so it can be changed at runtime (see POST /loglevel) without
// a restart; LOG_LEVEL only sets the initial value (default info — flip to
// debug for per-event detail).
//
// The JSON handler is wrapped in a throttling handler (LOG_THROTTLE_WINDOW,
// default 5s) that collapses bursts of identical records into one line plus a
// "(suppressed N)" rollup — a safety net so any hot loop can't flood the log.
func newLogger(logDir string) (*slog.Logger, io.Closer, *slog.LevelVar) {
	level := new(slog.LevelVar) // defaults to LevelInfo
	if lvl, ok := server.ParseLevel(os.Getenv("LOG_LEVEL")); ok {
		level.Set(lvl)
	}
	opts := &slog.HandlerOptions{Level: level}
	window := throttleWindow()

	build := func(w io.Writer) (*slog.Logger, io.Closer) {
		h := logthrottle.New(slog.NewJSONHandler(w, opts), window)
		return slog.New(h), handlerCloser(h)
	}

	if logDir == "" {
		l, c := build(os.Stdout)
		return l, c, level
	}

	logPath := filepath.Join(logDir, "probe.log")
	rw, err := logfile.Open(logPath, 5<<20, 3) // 5 MB per file, 3 backups
	if err != nil {
		l, hc := build(os.Stdout)
		l.Warn("probe log file unavailable, logging to stdout only", "path", logPath, "err", err)
		return l, hc, level
	}

	l, hc := build(io.MultiWriter(os.Stdout, rw))
	return l, multiCloser{hc, rw}, level
}

// throttleWindow reads LOG_THROTTLE_WINDOW as a Go duration (e.g. 5s). Empty
// uses the 5s default; a non-positive or unparseable value disables throttling.
func throttleWindow() time.Duration {
	s := os.Getenv("LOG_THROTTLE_WINDOW")
	if s == "" {
		return 5 * time.Second
	}
	d, err := time.ParseDuration(s)
	if err != nil {
		return 0
	}
	return d
}

// handlerCloser closes h if it exposes a Close method (the throttle handler
// does, to stop its sweeper); otherwise it is a no-op.
func handlerCloser(h slog.Handler) io.Closer {
	if c, ok := h.(io.Closer); ok {
		return c
	}
	return io.NopCloser(nil)
}

// multiCloser closes several closers, returning the first error.
type multiCloser []io.Closer

func (m multiCloser) Close() error {
	var first error
	for _, c := range m {
		if err := c.Close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}
