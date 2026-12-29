// Package server serves the probe API over a Unix socket. Handler lists every
// route; see the `internal/server/server.go` row in src/probe/AGENTS.md for
// what each carries.
//
// The socket is created 0600 and is otherwise unprotected — filesystem
// permissions are its access control. An optional TCP debug port serves the
// same API behind Authorization: Bearer <key> or X-API-Key: <key>; without an
// API key the port is never opened (#480).
//
// /health is the only route exempt from authentication, and is exactly a
// liveness ping: an unauthenticated caller learns that the process is up and
// nothing else. Everything the old combined /health disclosed — host paths,
// dataset names, device names — now sits behind auth on /info, and the
// preflight report's binary names, versions and command stderr stay on
// /diagnostics (#88).
//
// Diagnostic mode: when a core dependency fails preflight, functional routes
// return 503 rather than an empty-but-well-formed result the caller cannot
// distinguish from a genuinely idle NAS. See gated, and the ungated set in
// Handler.
package server

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/attachments"
	"github.com/justo/spinwatch/src/probe/internal/diskstats"
	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/iocapture"
	"github.com/justo/spinwatch/src/probe/internal/jobs"
	"github.com/justo/spinwatch/src/probe/internal/journal"
	"github.com/justo/spinwatch/src/probe/internal/placement"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
	"github.com/justo/spinwatch/src/probe/internal/remedies"
	"github.com/justo/spinwatch/src/probe/internal/smb"
	"github.com/justo/spinwatch/src/probe/internal/txg"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

// Config carries everything New needs. Several fields have interchangeable
// function types, so they are named rather than positional.
type Config struct {
	IOCapture *iocapture.Collector

	ZFSActivity func(pool string, from, to time.Time) []zfs.Activity
	TxgActivity func(pool string, from, to time.Time) []txg.Sample
	TxgOutcomes func(pool string, syncs []txg.SyncStamp) txg.Outcomes
	// DiskStats reports completed platter I/O per device in a window (#240).
	DiskStats func(from, to time.Time) []diskstats.Window
	Journal   func(from, to time.Time) ([]journal.Entry, error)
	// SMB samples Samba sessions at wake time; nil disables /smb/sessions.
	SMB func() ([]smb.Session, error)

	// ATA polls every non-scsi drive (#407). Required.
	ATA     *drives.ATA
	Standby drives.StandbyFn

	// EPCTimers defaults to drives.ReadEPCTimers when nil, matching Rotational.
	// It is called from EPCCache's background goroutine, never from a handler.
	EPCTimers drives.EPCTimersFn
	// EPCCache is built with production defaults when nil; tests pass one on their own clock.
	EPCCache *drives.EPCCache

	Pools        func() map[string]string
	HDDStandby   func() map[string]string
	AdvPowerMgmt func() map[string]string
	// Identity is disk.query's model and serial, used where smartctl gives none.
	Identity   func() map[string]platform.DiskIdentity
	PoolNames  func() []string
	PoolStatus func(context.Context, string) (zfs.PoolStatus, error)
	// Zvols reports whether a pool holds zvols, served on /pools; nil leaves it out.
	Zvols func(pool string) (bool, error)
	// CachedIdleSpares is the AVAIL spares in the last zpool status read, never a new one.
	CachedIdleSpares func(pool string) ([]string, time.Time, bool)

	// Rotational defaults to drives.IsRotational, Transport to drives.Classify;
	// Transport takes a kernel name (drives.KernelName).
	Rotational func(string) bool
	Transport  func(string) drives.Transport

	// ExcludedPools receives each /drives request's exclude_pools, so capture
	// follows core's switched-off set without a push (#390).
	ExcludedPools func(map[string]bool)

	// DebugPort empty disables the TCP port; so does an empty APIKey, since the
	// port is never served without one (#480).
	APIKey    string
	DebugPort string

	// LogLevel is the handler level shared with the logger, adjusted at runtime
	// by POST /loglevel. nil disables that route.
	LogLevel *slog.LevelVar
	Log      *slog.Logger
}

type Server struct {
	ioCapture     *iocapture.Collector
	placementFn   func() []placement.Fact
	discoveryFn   func() DiscoveryStatus
	attachmentsFn func() (attachments.Sweep, error)
	schedulesFn   func() (platform.TaskRegistry, bool)
	jobsFn        func(since time.Time) ([]jobs.Job, bool)
	taggedFn      func(ctx context.Context, prefix string) (platform.TaggedEntries, error)
	drivetempFn   func() (bool, error)
	sensorsFn     func() []SensorStatus
	remedies      *remedies.Runner
	disksFn       func(context.Context) ([]platform.Disk, error)
	platformFn    func() platform.Status
	setCredential func(platform.Config) error
	validateCred  func(context.Context, platform.Config) platform.Verdict
	zfsActivityFn func(pool string, from, to time.Time) []zfs.Activity
	txgActivityFn func(pool string, from, to time.Time) []txg.Sample
	txgOutcomesFn func(pool string, syncs []txg.SyncStamp) txg.Outcomes
	snapshotsFn   func(pool string, from, to time.Time) []zfs.SnapshotBatch
	atimeFn       func() ([]zfs.DatasetAtime, bool)
	diskStatsFn   func(from, to time.Time) []diskstats.Window
	journalFn     func(from, to time.Time) ([]journal.Entry, error)
	smbFn         func() ([]smb.Session, error)
	ata           *drives.ATA
	standbyFn     drives.StandbyFn
	epcTimersFn   drives.EPCTimersFn
	epcCache      *drives.EPCCache
	poolsFn       func() map[string]string
	hddStandbyFn  func() map[string]string
	advPowerFn    func() map[string]string
	identityFn    func() map[string]platform.DiskIdentity
	poolNamesFn   func() []string
	poolStatusFn  func(context.Context, string) (zfs.PoolStatus, error)
	zvolsFn       func(pool string) (bool, error)
	cachedSpares  func(pool string) ([]string, time.Time, bool)
	spares        spareMemory
	rotationalFn  func(string) bool
	transportFn   func(string) drives.Transport
	excludedFn    func(map[string]bool)
	apiKey        string
	debugPort     string
	logLevel      *slog.LevelVar
	logLevelBoot  slog.Level
	log           *slog.Logger

	// nil when preflight never ran: "not evaluated, serve normally", which is not
	// a failing report. Atomic because discovery replaces it while serving.
	compat atomic.Pointer[preflight.Report]

	readyFn func() bool
}

func New(cfg Config) *Server {
	rotational := cfg.Rotational
	if rotational == nil {
		rotational = drives.IsRotational
	}
	epcTimers := cfg.EPCTimers
	if epcTimers == nil {
		epcTimers = drives.ReadEPCTimers
	}
	epcCache := cfg.EPCCache
	if epcCache == nil {
		epcCache = drives.NewEPCCache(drives.EPCCacheConfig{Log: cfg.Log})
	}
	transport := cfg.Transport
	if transport == nil {
		transport = drives.Classify
	}
	// Taken before anything can call POST /loglevel: what LOG_LEVEL gave the
	// process, which core restores when a stored level is cleared (#400).
	var logLevelBoot slog.Level
	if cfg.LogLevel != nil {
		logLevelBoot = cfg.LogLevel.Level()
	}
	return &Server{
		ioCapture:     cfg.IOCapture,
		zfsActivityFn: cfg.ZFSActivity,
		txgActivityFn: cfg.TxgActivity,
		txgOutcomesFn: cfg.TxgOutcomes,
		diskStatsFn:   cfg.DiskStats,
		journalFn:     cfg.Journal,
		smbFn:         cfg.SMB,
		ata:           cfg.ATA,
		standbyFn:     cfg.Standby,
		epcTimersFn:   epcTimers,
		epcCache:      epcCache,
		poolsFn:       cfg.Pools,
		hddStandbyFn:  cfg.HDDStandby,
		advPowerFn:    cfg.AdvPowerMgmt,
		identityFn:    cfg.Identity,
		poolNamesFn:   cfg.PoolNames,
		poolStatusFn:  cfg.PoolStatus,
		zvolsFn:       cfg.Zvols,
		cachedSpares:  cfg.CachedIdleSpares,
		rotationalFn:  rotational,
		transportFn:   transport,
		excludedFn:    cfg.ExcludedPools,
		apiKey:        cfg.APIKey,
		debugPort:     cfg.DebugPort,
		logLevel:      cfg.LogLevel,
		logLevelBoot:  logLevelBoot,
		log:           cfg.Log,
	}
}

// SetPlacement attaches the placement collector behind /info's `placement`
// field (#130). Optional: a Server without one reports no findings, which is
// what an operator with everything on an SSD pool sees anyway, so nothing
// downstream needs to special-case it.
func (s *Server) SetPlacement(facts func() []placement.Fact) {
	s.placementFn = facts
}

// DiscoveryStatus is how current the pool topology on /info is, and why not if
// it is stale (#231). Declared here rather than imported so the API layer does
// not depend on where discovery gets its answer.
type DiscoveryStatus struct {
	LastRefresh time.Time `json:"last_refresh,omitzero"`
	Stale       bool      `json:"stale"`
	Error       string    `json:"error,omitempty"`
	// Pending is the SetReady gate itself, so core reads the same answer the
	// functional routes give.
	Pending bool `json:"pending"`
}

// SetDiscovery attaches the live pool topology's status.
func (s *Server) SetDiscovery(status func() DiscoveryStatus) {
	s.discoveryFn = status
}

// Optional; without a collector the route 404s rather than serving an empty
// list, which core reads as "nothing is configured" and retires stored rows on.
// A collector that has nothing to serve yet answers 503 for the same reason.
func (s *Server) SetAttachments(facts func() (attachments.Sweep, error)) {
	s.attachmentsFn = facts
}

// SetSchedules puts the task registry behind GET /platform/schedules (#236),
// with the same 404/503 contract as SetAttachments.
func (s *Server) SetSchedules(registry func() (platform.TaskRegistry, bool)) {
	s.schedulesFn = registry
}

// SetJobs puts the middleware job feed behind GET /platform/jobs (#237), with
// the same 404/503 contract as SetAttachments.
func (s *Server) SetJobs(since func(time.Time) ([]jobs.Job, bool)) {
	s.jobsFn = since
}

// SetTagged serves GET /platform/tagged (#427): init scripts and cron jobs whose
// tag field starts with core's prefix, read live. Without it the route 404s.
func (s *Server) SetTagged(read func(ctx context.Context, prefix string) (platform.TaggedEntries, error)) {
	s.taggedFn = read
}

// SetDisks serves GET /platform/disks: the disk settings TrueNAS holds, read live.
func (s *Server) SetDisks(read func(context.Context) ([]platform.Disk, error)) { s.disksFn = read }

// SetRemedies serves POST /remedies/action, /remedies/credential/validate and /platform/disks
// (#430): the only routes that change the NAS, each with a key lent for that request.
func (s *Server) SetRemedies(r *remedies.Runner) { s.remedies = r }

// SetDrivetemp puts whether the drivetemp module is loaded on /info (#427).
func (s *Server) SetDrivetemp(loaded func() (bool, error)) {
	s.drivetempFn = loaded
}

// SetPlatform attaches the middleware transport (#230). Optional: without one
// the platform block is omitted entirely, which is not the same as a transport
// reporting "disabled".
func (s *Server) SetPlatform(
	status func() platform.Status,
	setCredential func(platform.Config) error,
	validate func(context.Context, platform.Config) platform.Verdict,
) {
	s.platformFn = status
	s.setCredential = setCredential
	s.validateCred = validate
}

// SetPreflight attaches the report. One that is not OK puts the server in
// diagnostic mode; it may be replaced while serving.
func (s *Server) SetPreflight(report preflight.Report) {
	s.compat.Store(&report)
}

// SetReady gates the functional routes behind 503 until ready reports true —
// for a probe whose pool membership is unknown yet, which an empty 200 would
// report as a NAS with no drives. Call before serving.
func (s *Server) SetReady(ready func() bool) {
	s.readyFn = ready
}

// Handler returns the HTTP mux, usable in tests without a real socket.
//
// The ungated routes are exactly what an operator needs when the probe cannot
// do its job, so diagnostic mode must not take them away. /info is ungated for
// a second reason: the web poll loop stamps contact from it, so a 503 there
// would read as "probe unreachable" instead of "probe incompatible" (#88).
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	s.registerRoutes(mux.HandleFunc)
	return mux
}

// Register every route here unconditionally so the OpenAPI drift test sees it.
func (s *Server) registerRoutes(register func(string, func(http.ResponseWriter, *http.Request))) {
	register("GET /drives", s.gated(s.handleDrives))
	register("GET /pools", s.gated(s.handlePools))
	register("GET /io/query", s.gated(s.handleIOQuery))
	register("GET /io/drain", s.gated(s.handleIODrain))
	register("GET /io/health", s.handleIOHealth)
	register("GET /zfs/activity", s.gated(s.handleZFSActivity))
	register("GET /zfs/txgs", s.gated(s.handleZFSTxgs))
	register("GET /zfs/txgs/outcomes", s.gated(s.handleZFSTxgOutcomes))
	register("GET /zfs/snapshots", s.gated(s.handleZFSSnapshots))
	register("GET /zfs/atime", s.gated(s.handleZFSAtime))
	register("GET /diskstats/query", s.gated(s.handleDiskStats))
	register("GET /journal/query", s.gated(s.handleJournal))
	register("GET /smb/sessions", s.gated(s.handleSMB))
	register("POST /sleep", s.gated(s.handleSleep))
	register("POST /loglevel", s.handleLogLevel)
	register("POST /enhanced-tracing", s.handleEnhancedTracing)
	register("GET /platform/attachments", s.gated(s.handleAttachments))
	register("GET /platform/schedules", s.gated(s.handleSchedules))
	register("GET /platform/jobs", s.gated(s.handleJobs))
	register("GET /platform/tagged", s.gated(s.handleTagged))
	register("GET /platform/disks", s.gated(s.handleDisks))
	register("POST /platform/disks", s.handleUpdateDisks)
	register("POST /remedies/action", s.handleRemedyAction)
	register("POST /remedies/credential/validate", s.handleRemedyValidate)
	register("PUT /platform/credential", s.handlePlatformCredential)
	register("POST /platform/credential/validate", s.handlePlatformValidate)
	register("GET /health", s.handleHealth)
	register("GET /info", s.handleInfo)
	register("GET /diagnostics", s.handleDiagnostics)
}

const (
	shutdownGrace     = 3 * time.Second
	readHeaderTimeout = 10 * time.Second
)

// ListenAndServe serves the probe until cancellation or a socket listener failure.
func (s *Server) ListenAndServe(ctx context.Context, socketPath string) error {
	listener, err := listenPrivate(socketPath)
	if err != nil {
		return err
	}
	defer listener.Close()

	socketServer := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: readHeaderTimeout}
	listeners := []httpListener{{socketServer, listener}}
	if debugServer := s.newDebugServer(); debugServer != nil {
		debugListener, err := net.Listen("tcp", debugServer.Addr)
		if err != nil {
			s.log.Warn("debug server error", "err", err)
		} else {
			listeners = append(listeners, httpListener{debugServer, debugListener})
			s.log.Info("debug server listening", "port", s.debugPort)
		}
	}

	s.log.Info("probe listening", "socket", socketPath)
	return serveUntilDone(ctx, listeners, s.log)
}

type httpListener struct {
	server   *http.Server
	listener net.Listener
}

func serveUntilDone(ctx context.Context, listeners []httpListener, log *slog.Logger) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	serveResults := make(chan error, len(listeners))
	for i, l := range listeners {
		go func() {
			err := l.server.Serve(l.listener)
			if i == 0 {
				cancel()
			} else {
				if !errors.Is(err, http.ErrServerClosed) {
					log.Warn("debug server error", "err", err)
				}
				err = nil
			}
			serveResults <- err
		}()
	}
	<-ctx.Done()

	// Serve returns as soon as Shutdown closes its listener. Wait for both
	// Shutdown calls so in-flight requests have the full shared grace (#619).
	shutdownCtx, stop := context.WithTimeout(context.Background(), shutdownGrace)
	defer stop()
	var draining sync.WaitGroup
	for _, l := range listeners {
		draining.Go(func() {
			if err := l.server.Shutdown(shutdownCtx); err != nil {
				_ = l.server.Close()
			}
		})
	}
	draining.Wait()

	var serveErr error
	for range listeners {
		if err := <-serveResults; !errors.Is(err, http.ErrServerClosed) {
			serveErr = errors.Join(serveErr, err)
		}
	}
	return serveErr
}

// newDebugServer is nil unless both DEBUG_PORT and API_KEY are set. A port with
// no key is refused rather than served open: it carries the NAS's file
// activity and POST /sleep (#480).
func (s *Server) newDebugServer() *http.Server {
	if s.debugPort == "" {
		return nil
	}
	if s.apiKey == "" {
		s.log.Error("DEBUG_PORT is set without API_KEY; the TCP listener was not started", "port", s.debugPort)
		return nil
	}
	return &http.Server{
		Addr:              "0.0.0.0:" + s.debugPort,
		Handler:           s.authMiddleware(s.Handler()),
		ReadHeaderTimeout: readHeaderTimeout,
	}
}

// resolveDevices returns the devices this probe manages — the rotational pool
// members — plus the pool map. It gates every device-targeted route.
func (s *Server) resolveDevices() (devices []string, pools map[string]string) {
	pools = s.poolsFn()
	devices = make([]string, 0, len(pools))
	for device := range pools {
		if s.rotationalFn(device) {
			devices = append(devices, device)
		}
	}
	return devices, pools
}
