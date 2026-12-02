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
// nothing else. Everything the old combined /health disclosed — host paths in
// watch_paths, dataset names in mount_table, device names — now sits behind
// auth on /info, and the preflight report's binary names, versions and command
// stderr stay on /diagnostics (#88).
//
// Diagnostic mode: when a core dependency fails preflight, functional routes
// return 503 rather than an empty-but-well-formed result the caller cannot
// distinguish from a genuinely idle NAS. See gated, and the ungated set in
// Handler.
package server

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/attachments"
	"github.com/justo/spinwatch/src/probe/internal/diskstats"
	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/events/capture"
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
	Buffer     *events.Buffer
	WatchPaths func() []string
	MountTable func() map[string]string
	// PoolAccess reports which host datasets the container was not given (#249).
	PoolAccess func() []capture.PoolAccess

	ZFSActivity func(pool string, from, to time.Time) []zfs.Activity
	TxgActivity func(pool string, from, to time.Time) []txg.Sample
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
	PoolStatus func(pool string) (zfs.PoolStatus, error)
	// CachedIdleSpares is the AVAIL spares in the last zpool status read, never a new one.
	CachedIdleSpares func(pool string) ([]string, time.Time, bool)

	// Rotational defaults to drives.IsRotational, Transport to drives.Classify;
	// Transport takes a kernel name (drives.KernelName).
	Rotational func(string) bool
	Transport  func(string) drives.Transport

	// ExcludedPools receives each /drives request's exclude_pools, so the
	// watch paths follow core's switched-off set without a push (#390).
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
	buf           *events.Buffer
	watchPathsFn  func() []string
	mountTableFn  func() map[string]string
	poolAccessFn  func() []capture.PoolAccess
	placementFn   func() []placement.Fact
	discoveryFn   func() DiscoveryStatus
	attachmentsFn func() (attachments.Sweep, error)
	schedulesFn   func() (platform.TaskRegistry, bool)
	jobsFn        func(since time.Time) ([]jobs.Job, bool)
	taggedFn      func(ctx context.Context, prefix string) (platform.TaggedEntries, error)
	drivetempFn   func() (bool, error)
	sensorsFn     func() []SensorStatus
	remedies      *remedies.Runner
	platformFn    func() platform.Status
	setCredential func(platform.Config) error
	validateCred  func(context.Context, platform.Config) platform.Verdict
	zfsActivityFn func(pool string, from, to time.Time) []zfs.Activity
	txgActivityFn func(pool string, from, to time.Time) []txg.Sample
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
	poolStatusFn  func(pool string) (zfs.PoolStatus, error)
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
		buf:           cfg.Buffer,
		watchPathsFn:  cfg.WatchPaths,
		mountTableFn:  cfg.MountTable,
		poolAccessFn:  cfg.PoolAccess,
		zfsActivityFn: cfg.ZFSActivity,
		txgActivityFn: cfg.TxgActivity,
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

// SetRemedies serves POST /remedies/action and /remedies/credential/validate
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
	mux.HandleFunc("GET /drives", s.gated(s.handleDrives))
	mux.HandleFunc("GET /pools", s.gated(s.handlePools))
	mux.HandleFunc("GET /events/query", s.gated(s.handleEventsQuery))
	mux.HandleFunc("GET /events/drain", s.gated(s.handleEventsDrain))
	mux.HandleFunc("GET /zfs/activity", s.gated(s.handleZFSActivity))
	mux.HandleFunc("GET /zfs/txgs", s.gated(s.handleZFSTxgs))
	mux.HandleFunc("GET /zfs/snapshots", s.gated(s.handleZFSSnapshots))
	mux.HandleFunc("GET /zfs/atime", s.gated(s.handleZFSAtime))
	mux.HandleFunc("GET /diskstats/query", s.gated(s.handleDiskStats))
	mux.HandleFunc("GET /journal/query", s.gated(s.handleJournal))
	mux.HandleFunc("GET /smb/sessions", s.gated(s.handleSMB))
	mux.HandleFunc("POST /sleep", s.gated(s.handleSleep))
	mux.HandleFunc("POST /loglevel", s.handleLogLevel)
	mux.HandleFunc("GET /platform/attachments", s.gated(s.handleAttachments))
	mux.HandleFunc("GET /platform/schedules", s.gated(s.handleSchedules))
	mux.HandleFunc("GET /platform/jobs", s.gated(s.handleJobs))
	mux.HandleFunc("GET /platform/tagged", s.gated(s.handleTagged))
	mux.HandleFunc("POST /remedies/action", s.handleRemedyAction)
	mux.HandleFunc("POST /remedies/credential/validate", s.handleRemedyValidate)
	mux.HandleFunc("PUT /platform/credential", s.handlePlatformCredential)
	mux.HandleFunc("POST /platform/credential/validate", s.handlePlatformValidate)
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /info", s.handleInfo)
	mux.HandleFunc("GET /metrics", s.handleMetrics)
	mux.HandleFunc("GET /diagnostics", s.handleDiagnostics)
	return mux
}

const (
	// Under Docker's default 10s stop timeout, after which SIGKILL ends it anyway.
	shutdownGrace     = 8 * time.Second
	readHeaderTimeout = 10 * time.Second
)

// ListenAndServe listens on socketPath and serves until ctx is cancelled.
func (s *Server) ListenAndServe(ctx context.Context, socketPath string) error {
	_ = os.Remove(socketPath)

	listener, err := listenPrivate(socketPath)
	if err != nil {
		return err
	}

	socketServer := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: readHeaderTimeout}
	debugServer := s.newDebugServer()
	if debugServer != nil {
		go func() {
			s.log.Info("debug server listening", "port", s.debugPort)
			if err := debugServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				s.log.Warn("debug server error", "err", err)
			}
		}()
	}

	s.log.Info("probe listening", "socket", socketPath)
	if err := serveUntilDone(ctx, socketServer, listener, debugServer); err != nil {
		return err
	}
	_ = os.Remove(socketPath)
	return nil
}

// serveUntilDone returns only after Shutdown has drained in-flight requests or
// shutdownGrace ran out. Serve returns the moment Shutdown starts, and a caller
// that exits then kills a remedy apply after its entries were created but before
// core learns their ids (#619).
func serveUntilDone(ctx context.Context, primary *http.Server, listener net.Listener, others ...*http.Server) error {
	var drained sync.WaitGroup
	for _, srv := range append([]*http.Server{primary}, others...) {
		if srv == nil {
			continue
		}
		drained.Add(1)
		go func() {
			defer drained.Done()
			shutdownOnCancel(ctx, srv)
		}()
	}
	if err := primary.Serve(listener); err != nil && err != http.ErrServerClosed {
		return err
	}
	drained.Wait()
	return nil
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

func shutdownOnCancel(ctx context.Context, srv *http.Server) {
	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownGrace)
	defer cancel()
	srv.Shutdown(shutdownCtx) //nolint:errcheck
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
