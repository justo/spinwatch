// Package server serves the probe API over a Unix socket.
//
// Routes:
//
//	GET  /drives         — all drives with current power state and identity
//	GET  /pools          — all discovered pools with current zpool health state
//	GET  /events/query   — query the sliding event window around a wake time
//	GET  /events/drain   — drain new events since a seq cursor (continuous attribution)
//	GET  /zfs/activity   — ZFS maintenance activity (scrub/resilver/trim) in a window
//	GET  /zfs/txgs       — ZFS txg sync activity (dirty-data flushes) in a window
//	GET  /journal/query  — host-daemon journal entries correlated to a wake window
//	POST /sleep          — force a drive into standby (hdparm -y)
//	POST /loglevel       — change the slog level at runtime (?level=debug|info|warn|error)
//	PUT  /platform/credential — install the TrueNAS API key core holds (#242)
//	GET  /health         — liveness only: bare 200, empty body
//	GET  /info           — watch paths, mount table, monitored devices, placement facts, compat verdict
//	GET  /metrics        — event-buffer counters (size, capacity, dropped)
//	GET  /diagnostics    — full startup preflight report (authenticated)
//
// Socket is created with 0600 permissions. An optional TCP debug port
// serves the full API, controlled by the debugPort constructor argument.
// When apiKey is set, the TCP port requires Authorization: Bearer <key>
// or X-API-Key: <key>; /health is exempt. The Unix socket is unprotected
// (filesystem permissions are sufficient there).
//
// Diagnostic mode: when a core dependency fails preflight (see SetPreflight and
// internal/preflight), every functional route above returns 503 "unmet
// dependencies" instead of an empty-but-well-formed result the caller cannot
// distinguish from a genuinely idle NAS. /health, /info, /metrics,
// /diagnostics and /loglevel keep serving — they are what an operator needs
// when the probe is broken, and /info in particular is what the web poll loop
// stamps contact from, so taking it away in diagnostic mode would report the
// probe as unreachable exactly when it is trying to explain itself (#88).
//
// /health is the only route exempt from authentication, and it is exactly a
// liveness ping: an unauthenticated caller learns that the process is up and
// nothing else. Everything the old combined /health used to disclose without
// credentials — host filesystem paths in watch_paths, ZFS dataset names in
// mount_table, device names — now sits behind auth on /info, and the preflight
// report's binary names, versions and command stderr stay on /diagnostics.
package server

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/journal"
	"github.com/justo/spinwatch/src/probe/internal/placement"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/preflight"
	"github.com/justo/spinwatch/src/probe/internal/txg"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

const maxWindowSeconds = 300

// Drive is the response element for GET /drives.
type Drive struct {
	Device string `json:"device"`
	Pool   string `json:"pool,omitempty"`
	Model  string `json:"model"`
	Serial string `json:"serial"`
	State  string `json:"state"`
}

// Pool is the response element for GET /pools.
//
// Health is the pool's own `state:` line. The vdev list is what lets a consumer
// name the drive in trouble, and what makes a pool that reads ONLINE while a
// member rebuilds distinguishable from one that is genuinely fine (#209).
type Pool struct {
	Name       string     `json:"name"`
	Health     string     `json:"health"`
	StatusText string     `json:"status_text,omitempty"`
	ErrorsText string     `json:"errors_text,omitempty"`
	Vdevs      []zfs.Vdev `json:"vdevs"`
}

// Server serves the probe HTTP API over a Unix socket.
type Server struct {
	buf           *events.Buffer
	watchPathsFn  func() []string
	mountTableFn  func() map[string]string
	placementFn   func() []placement.Fact
	platformFn    func() platform.Status
	setCredential func(platform.Config) error
	zfsActivityFn func(pool string, lo, hi time.Time) []zfs.Activity
	txgActivityFn func(pool string, lo, hi time.Time) []txg.Sample
	journalFn     func(lo, hi time.Time) ([]journal.Entry, error)
	allowlist     map[string]bool
	stateFn       drives.StateFn
	inventoryFn   drives.InventoryFn
	standbyFn     drives.StandbyFn
	poolsFn       func() map[string]string
	poolNamesFn   func() []string
	poolStatusFn  func(pool string) (zfs.PoolStatus, error)
	rotationalFn  func(string) bool // injectable; defaults to isRotational
	apiKey        string
	debugPort     string
	logLevel      *slog.LevelVar // atomically adjustable handler level; nil disables /loglevel
	log           *slog.Logger

	// compat is the startup preflight report, or nil when preflight was never
	// run (tests, and any caller that skips SetPreflight). nil is deliberately
	// not the same as a failing report: no report means "not evaluated, serve
	// normally", so attaching preflight is opt-in and cannot accidentally gate
	// a server that never asked for it.
	compat *preflight.Report
}

// SetPlacement attaches the placement collector behind /info's `placement`
// field (#130). Optional, like SetPreflight: a Server without one reports no
// findings, which is the same thing an operator with everything on an SSD pool
// sees, so nothing downstream needs to special-case it.
func (s *Server) SetPlacement(fn func() []placement.Fact) {
	s.placementFn = fn
}

// SetPlatform attaches the middleware transport (#230). Optional, like
// SetPlacement: without one the platform block is omitted entirely, which is
// not the same as a transport reporting "disabled".
func (s *Server) SetPlatform(status func() platform.Status, setCredential func(platform.Config) error) {
	s.platformFn = status
	s.setCredential = setCredential
}

// SetPreflight attaches the startup preflight report. A report that is not OK
// puts the server in diagnostic mode: functional endpoints return 503 rather
// than misleading empty data, while /health, /info, /metrics and /diagnostics
// keep serving so the UI can load and explain what is wrong.
func (s *Server) SetPreflight(r preflight.Report) {
	s.compat = &r
}

// diagnosticMode reports whether a core dependency failed preflight.
func (s *Server) diagnosticMode() bool {
	return s.compat != nil && !s.compat.OK
}

// New creates a Server. Pass an empty debugPort to disable the TCP API endpoint.
// Pass an empty apiKey to disable authentication on the TCP port.
// Pass nil or empty allowlist to accept any device discovered by poolsFn.
func New(
	buf *events.Buffer,
	watchPathsFn func() []string,
	mountTableFn func() map[string]string,
	zfsActivityFn func(pool string, lo, hi time.Time) []zfs.Activity,
	txgActivityFn func(pool string, lo, hi time.Time) []txg.Sample,
	journalFn func(lo, hi time.Time) ([]journal.Entry, error),
	allowlist []string,
	stateFn drives.StateFn,
	inventoryFn drives.InventoryFn,
	standbyFn drives.StandbyFn,
	poolsFn func() map[string]string,
	poolNamesFn func() []string,
	poolStatusFn func(pool string) (zfs.PoolStatus, error),
	apiKey string,
	debugPort string,
	logLevel *slog.LevelVar,
	log *slog.Logger,
) *Server {
	al := make(map[string]bool, len(allowlist))
	for _, d := range allowlist {
		al[d] = true
	}
	return &Server{
		buf:           buf,
		watchPathsFn:  watchPathsFn,
		mountTableFn:  mountTableFn,
		zfsActivityFn: zfsActivityFn,
		txgActivityFn: txgActivityFn,
		journalFn:     journalFn,
		allowlist:     al,
		stateFn:       stateFn,
		inventoryFn:   inventoryFn,
		standbyFn:     standbyFn,
		poolsFn:       poolsFn,
		poolNamesFn:   poolNamesFn,
		poolStatusFn:  poolStatusFn,
		rotationalFn:  isRotational,
		apiKey:        apiKey,
		debugPort:     debugPort,
		logLevel:      logLevel,
		log:           log,
	}
}

// authMiddleware enforces API key authentication when s.apiKey is set.
// Accepts Authorization: Bearer <key> or X-API-Key: <key>.
// /health is always exempt so liveness probes work without credentials.
func (s *Server) authMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.apiKey == "" || r.URL.Path == "/health" {
			next.ServeHTTP(w, r)
			return
		}
		auth := r.Header.Get("Authorization")
		if strings.HasPrefix(auth, "Bearer ") && auth[len("Bearer "):] == s.apiKey {
			next.ServeHTTP(w, r)
			return
		}
		if r.Header.Get("X-API-Key") == s.apiKey {
			next.ServeHTTP(w, r)
			return
		}
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	})
}

// guardCredentialRoute refuses the credential route on the TCP listener when no
// API key is set. authMiddleware waves everything through in that case, which is
// tolerable for reads and for /sleep, but this route accepts a credential and
// can repoint the transport at another host — it must never be open.
// The Unix socket does not go through this: 0600 file permissions are its control.
func (s *Server) guardCredentialRoute(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.apiKey == "" && r.URL.Path == "/platform/credential" {
			writeError(w, http.StatusForbidden,
				"the platform credential can only be set over the Unix socket, or with API_KEY configured")
			return
		}
		next.ServeHTTP(w, r)
	})
}

// gated wraps a functional endpoint so it returns 503 in diagnostic mode.
//
// The alternative — serving the handler anyway — is what this is here to
// prevent: with discovery and the sensors never started, every one of these
// would return a perfectly well-formed empty result, which the web service
// cannot tell apart from "the NAS genuinely has no drives". A 503 naming the
// failed checks is the honest answer.
func (s *Server) gated(h http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.diagnosticMode() {
			h(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		json.NewEncoder(w).Encode(map[string]any{ //nolint:errcheck
			"error":         "unmet dependencies",
			"detail":        "the probe is running in diagnostic mode; see GET /diagnostics",
			"failed_checks": s.compat.Failures(),
		})
	}
}

// Handler returns the HTTP mux (useful for testing without a real socket).
//
// /health, /info, /metrics, /diagnostics and /loglevel are ungated: they are
// exactly what an operator needs when the probe cannot do its job, so
// diagnostic mode must not take them away. /info is ungated for a second
// reason — the web poll loop stamps contact from it, so a 503 there would read
// as "probe unreachable" instead of "probe incompatible" (#88).
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /drives", s.gated(s.handleDrives))
	mux.HandleFunc("GET /pools", s.gated(s.handlePools))
	mux.HandleFunc("GET /events/query", s.gated(s.handleEventsQuery))
	mux.HandleFunc("GET /events/drain", s.gated(s.handleEventsDrain))
	mux.HandleFunc("GET /zfs/activity", s.gated(s.handleZFSActivity))
	mux.HandleFunc("GET /zfs/txgs", s.gated(s.handleZFSTxgs))
	mux.HandleFunc("GET /journal/query", s.gated(s.handleJournal))
	mux.HandleFunc("POST /sleep", s.gated(s.handleSleep))
	mux.HandleFunc("POST /loglevel", s.handleLogLevel)
	mux.HandleFunc("PUT /platform/credential", s.handlePlatformCredential)
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /info", s.handleInfo)
	mux.HandleFunc("GET /metrics", s.handleMetrics)
	mux.HandleFunc("GET /diagnostics", s.handleDiagnostics)
	return mux
}

// ListenAndServe listens on socketPath and serves until ctx is cancelled.
func (s *Server) ListenAndServe(ctx context.Context, socketPath string) error {
	_ = os.Remove(socketPath)

	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		return err
	}
	if err := os.Chmod(socketPath, 0o600); err != nil {
		ln.Close()
		return err
	}

	srv := &http.Server{Handler: s.Handler()}

	if s.debugPort != "" {
		debugSrv := &http.Server{Addr: "0.0.0.0:" + s.debugPort, Handler: s.authMiddleware(s.guardCredentialRoute(s.Handler()))}
		go func() {
			s.log.Info("debug server listening", "port", s.debugPort)
			if err := debugSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				s.log.Warn("debug server error", "err", err)
			}
		}()
		go func() {
			<-ctx.Done()
			shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			debugSrv.Shutdown(shutCtx) //nolint:errcheck
		}()
	}

	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		srv.Shutdown(shutCtx) //nolint:errcheck
	}()

	s.log.Info("probe listening", "socket", socketPath)
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		return err
	}
	_ = os.Remove(socketPath)
	return nil
}

// resolveDevices returns the set of devices this probe manages, applying the
// same allowlist + rotational filter that gates every device-targeted route.
// Returns (devices, pools) so callers that need pool info don't have to look
// it up again.
//
// Rules:
//   - allowlist non-empty → return exactly the allowlist (operator-curated).
//   - allowlist empty     → return rotational devices found in poolsFn.
func (s *Server) resolveDevices() (devices []string, pools map[string]string) {
	pools = s.poolsFn()
	if len(s.allowlist) > 0 {
		devices = make([]string, 0, len(s.allowlist))
		for d := range s.allowlist {
			devices = append(devices, d)
		}
		return devices, pools
	}
	devices = make([]string, 0, len(pools))
	for d := range pools {
		if s.rotationalFn(d) {
			devices = append(devices, d)
		}
	}
	return devices, pools
}

func (s *Server) handleDrives(w http.ResponseWriter, r *http.Request) {
	devices, pools := s.resolveDevices()

	type result struct {
		drive Drive
		ok    bool
	}
	results := make([]result, len(devices))

	var wg sync.WaitGroup
	for i, dev := range devices {
		wg.Add(1)
		go func(idx int, device string) {
			defer wg.Done()
			state, err := s.stateFn(device)
			if err != nil {
				s.log.Warn("state query failed", "device", device, "err", err)
				return
			}
			info, err := s.inventoryFn(device)
			if err != nil {
				s.log.Warn("inventory query failed", "device", device, "err", err)
				return
			}
			results[idx] = result{
				drive: Drive{
					Device: device,
					Pool:   pools[device],
					Model:  info.Model,
					Serial: info.Serial,
					State:  state,
				},
				ok: true,
			}
		}(i, dev)
	}
	wg.Wait()

	driveList := make([]Drive, 0, len(devices))
	for _, res := range results {
		if res.ok {
			driveList = append(driveList, res.drive)
		}
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(driveList) //nolint:errcheck
}

// handlePools returns the current zpool health for every discovered pool.
// Health is read on demand — one `zpool status` per pool per request — since
// the web service polls this each tick to alert on non-ONLINE pools. A pool
// whose status cannot be read or parsed is omitted rather than failing the
// response, mirroring how /drives skips unreadable devices.
func (s *Server) handlePools(w http.ResponseWriter, r *http.Request) {
	poolList := []Pool{}
	if s.poolNamesFn != nil && s.poolStatusFn != nil {
		for _, name := range s.poolNamesFn() {
			st, err := s.poolStatusFn(name)
			if err != nil {
				// Warn, not Debug: an omitted pool looks identical to a pool
				// that no longer exists, which is exactly what the web
				// service's drive-vanished/pool-health alerts key on. Repeats
				// collapse via logthrottle.
				s.log.Warn("pool health read failed — pool omitted from /pools",
					"pool", name, "err", err)
				continue
			}
			poolList = append(poolList, Pool{
				Name:       st.Name,
				Health:     st.Health,
				StatusText: st.StatusText,
				ErrorsText: st.ErrorsText,
				Vdevs:      st.Vdevs,
			})
		}
	}

	s.log.Debug("pools query", "found", len(poolList))
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(poolList) //nolint:errcheck
}

// parseWindow reads the woken_at (required) and window_seconds (optional,
// default 30, capped at maxWindowSeconds) query params shared by the wake-window
// endpoints. On error it writes a 400 and returns ok=false.
func parseWindow(w http.ResponseWriter, q url.Values) (wokenAtUnix int64, windowSeconds int, ok bool) {
	wokenAtUnix, err := strconv.ParseInt(q.Get("woken_at"), 10, 64)
	if err != nil {
		http.Error(w, "invalid woken_at", http.StatusBadRequest)
		return 0, 0, false
	}
	windowSeconds = 30
	if ws := q.Get("window_seconds"); ws != "" {
		n, err := strconv.Atoi(ws)
		if err != nil {
			http.Error(w, "invalid window_seconds", http.StatusBadRequest)
			return 0, 0, false
		}
		windowSeconds = n
	}
	if windowSeconds <= 0 {
		windowSeconds = 30
	}
	if windowSeconds > maxWindowSeconds {
		windowSeconds = maxWindowSeconds
	}
	return wokenAtUnix, windowSeconds, true
}

func (s *Server) handleEventsQuery(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()

	wokenAtUnix, windowSeconds, ok := parseWindow(w, q)
	if !ok {
		return
	}

	paths := q["paths"]

	watchPaths := s.watchPathsFn()
	if len(watchPaths) > 0 {
		for _, p := range paths {
			if !isAllowedPath(p, watchPaths) {
				http.Error(w, "path not in watch list", http.StatusForbidden)
				return
			}
		}
	}

	wokenAt := time.Unix(wokenAtUnix, 0)
	window := time.Duration(windowSeconds) * time.Second
	evts := s.buf.Query(wokenAt, window, paths)

	s.log.Info("wake attribution query", "woken_at", wokenAt, "window_seconds", windowSeconds, "paths", paths, "events_found", len(evts))

	// Roll matched events up by attribution identity rather than logging one
	// line each: a single query can match thousands of buffered events that
	// collapse to a handful of distinct (process, pid, container) tuples. Full
	// per-event detail stays available at DEBUG.
	if len(evts) > 0 {
		type ident struct {
			process       string
			pid           int
			containerName string
		}
		counts := make(map[ident]int)
		for _, e := range evts {
			counts[ident{e.Process, e.PID, e.ContainerName}]++
		}
		rows := make([]ident, 0, len(counts))
		for id := range counts {
			rows = append(rows, id)
		}
		slices.SortFunc(rows, func(a, b ident) int { return counts[b] - counts[a] })

		const topN = 5
		top := make([]string, 0, min(topN, len(rows)))
		for _, id := range rows[:min(topN, len(rows))] {
			name := id.containerName
			if name == "" {
				name = "-"
			}
			top = append(top, fmt.Sprintf("%s/%d/%s=%d", id.process, id.pid, name, counts[id]))
		}
		s.log.Info("attribution summary", "events", len(evts), "distinct", len(rows), "top", top)

		for _, e := range evts {
			s.log.Debug("attributed event", "process", e.Process, "pid", e.PID, "container_id", e.ContainerID, "container_name", e.ContainerName, "path", e.Path, "at", e.At)
		}
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(evts) //nolint:errcheck
}

// handleEventsDrain returns buffered events with seq greater than since_seq,
// ordered oldest-first, for wake-independent continuous attribution. Unlike
// /events/query it is decoupled from any wake time: the caller advances the
// returned next_seq cursor each tick so events are read exactly once with no
// window boundary gaps or double-counts. The same path-allowlist check applies.
func (s *Server) handleEventsDrain(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()

	var sinceSeq uint64
	if ss := q.Get("since_seq"); ss != "" {
		n, err := strconv.ParseUint(ss, 10, 64)
		if err != nil {
			http.Error(w, "invalid since_seq", http.StatusBadRequest)
			return
		}
		sinceSeq = n
	}

	paths := q["paths"]
	watchPaths := s.watchPathsFn()
	if len(watchPaths) > 0 {
		for _, p := range paths {
			if !isAllowedPath(p, watchPaths) {
				http.Error(w, "path not in watch list", http.StatusForbidden)
				return
			}
		}
	}

	evts, nextSeq := s.buf.Drain(sinceSeq, paths)
	s.log.Debug("events drain", "since_seq", sinceSeq, "next_seq", nextSeq, "events", len(evts), "dropped", s.buf.Dropped())

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{ //nolint:errcheck
		"events":   evts,
		"next_seq": nextSeq,
		"dropped":  s.buf.Dropped(),
	})
}

// handleZFSActivity returns ZFS maintenance activity (scrub/resilver/trim)
// overlapping the wake window for a pool. Used by web to attribute wakes that
// have no userspace file event behind them.
func (s *Server) handleZFSActivity(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	wokenAtUnix, windowSeconds, ok := parseWindow(w, q)
	if !ok {
		return
	}

	out := []zfs.Activity{}
	if s.zfsActivityFn != nil {
		window := time.Duration(windowSeconds) * time.Second
		wokenAt := time.Unix(wokenAtUnix, 0)
		if got := s.zfsActivityFn(q.Get("pool"), wokenAt.Add(-window), wokenAt.Add(window)); got != nil {
			out = got
		}
	}

	s.log.Info("zfs activity query", "pool", q.Get("pool"), "window_seconds", windowSeconds, "found", len(out))
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(out) //nolint:errcheck
}

// handleZFSTxgs returns ZFS transaction-group sync samples (dirty-data flushes)
// overlapping the wake window for a pool. Used by web to tell a write-flush wake
// apart from an external-poll wake.
func (s *Server) handleZFSTxgs(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	wokenAtUnix, windowSeconds, ok := parseWindow(w, q)
	if !ok {
		return
	}

	out := []txg.Sample{}
	if s.txgActivityFn != nil {
		window := time.Duration(windowSeconds) * time.Second
		wokenAt := time.Unix(wokenAtUnix, 0)
		if got := s.txgActivityFn(q.Get("pool"), wokenAt.Add(-window), wokenAt.Add(window)); got != nil {
			out = got
		}
	}

	s.log.Info("zfs txgs query", "pool", q.Get("pool"), "window_seconds", windowSeconds, "found", len(out))
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(out) //nolint:errcheck
}

// handleJournal returns host-daemon journal entries in the wake window. Unlike
// the buffered sensors this queries journald on demand, so a slow or absent
// journal degrades to an empty result (logged) rather than failing the wake.
func (s *Server) handleJournal(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	wokenAtUnix, windowSeconds, ok := parseWindow(w, q)
	if !ok {
		return
	}

	out := []journal.Entry{}
	if s.journalFn != nil {
		window := time.Duration(windowSeconds) * time.Second
		wokenAt := time.Unix(wokenAtUnix, 0)
		entries, err := s.journalFn(wokenAt.Add(-window), wokenAt.Add(window))
		if err != nil {
			s.log.Warn("journal query failed", "window_seconds", windowSeconds, "err", err)
		} else if entries != nil {
			out = entries
		}
	}

	s.log.Info("journal query", "window_seconds", windowSeconds, "found", len(out))
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(out) //nolint:errcheck
}

// handleSleep forces a drive into standby via hdparm -y. The device query
// parameter must match a device this probe manages — i.e. one that would
// appear in GET /drives. Returns 204 on success, 400 if the parameter is
// missing, 404 if the device is not managed, or 500 if hdparm exits non-zero.
func (s *Server) handleSleep(w http.ResponseWriter, r *http.Request) {
	device := r.URL.Query().Get("device")
	if device == "" {
		http.Error(w, "missing device parameter", http.StatusBadRequest)
		return
	}

	managed, _ := s.resolveDevices()
	if !slices.Contains(managed, device) {
		// Not in our managed set: either not in the allowlist (when one is
		// set) or not a rotational pool device. Either way: 404, no leak.
		http.Error(w, "device not managed by this probe", http.StatusNotFound)
		return
	}

	s.log.Info("standby requested", "device", device)
	if err := s.standbyFn(device); err != nil {
		s.log.Warn("standby failed", "device", device, "err", err)
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleLogLevel adjusts the active slog level at runtime via the LevelVar
// shared with the logger's handler, so no restart is needed. Returns 204 on
// success, 400 for a missing or unrecognized level, and 503 if the server was
// built without an adjustable level.
func (s *Server) handleLogLevel(w http.ResponseWriter, r *http.Request) {
	if s.logLevel == nil {
		http.Error(w, "runtime log level not configurable", http.StatusServiceUnavailable)
		return
	}
	raw := r.URL.Query().Get("level")
	if raw == "" {
		http.Error(w, "missing level parameter", http.StatusBadRequest)
		return
	}
	level, ok := ParseLevel(raw)
	if !ok {
		http.Error(w, "invalid level: must be debug, info, warn, or error", http.StatusBadRequest)
		return
	}
	s.logLevel.Set(level)
	s.log.Info("log level changed", "level", level)
	w.WriteHeader(http.StatusNoContent)
}

// ParseLevel maps a level name (debug/info/warn/error, case-insensitive) to a
// slog.Level. ok is false for unrecognized names.
func ParseLevel(name string) (level slog.Level, ok bool) {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "debug":
		return slog.LevelDebug, true
	case "info":
		return slog.LevelInfo, true
	case "warn", "warning":
		return slog.LevelWarn, true
	case "error":
		return slog.LevelError, true
	default:
		return 0, false
	}
}

// handleHealth is a liveness ping and nothing else: bare 200, empty body.
//
// It answers in diagnostic mode by design — the container *is* up and
// answering, and a failing liveness check would make an orchestrator kill the
// one process that can explain the fault. Everything the response used to
// carry moved to /info and /metrics in #88; this is the only unauthenticated
// route, so what it discloses is exactly "the process is up".
func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.WriteHeader(http.StatusOK)
}

// handleInfo serves the bootstrap/capability handshake: what the probe is
// watching, how to map its paths onto datasets, and whether it passed preflight.
//
// Authenticated, unlike /health — watch_paths and mount_table are host
// filesystem paths and ZFS dataset names, placement names both plus the
// Docker data-root, and monitored_devices names the
// drives. Ungated in diagnostic mode: the web poll loop stamps
// probe_last_contact from this route (it cannot stamp from /drives, which 503s
// when preflight failed), so gating it would report the probe as unreachable
// rather than incompatible.
func (s *Server) handleInfo(w http.ResponseWriter, r *http.Request) {
	devices := make([]string, 0, len(s.allowlist))
	for d := range s.allowlist {
		devices = append(devices, d)
	}
	watchPaths := s.watchPathsFn()
	if watchPaths == nil {
		watchPaths = []string{}
	}
	mountTable := map[string]string{}
	if s.mountTableFn != nil {
		if mt := s.mountTableFn(); mt != nil {
			mountTable = mt
		}
	}
	// Always an array, never null: an older probe omits the key entirely, and
	// that absence is how a caller tells "this probe cannot report placement"
	// apart from "it looked and found nothing".
	facts := []placement.Fact{}
	if s.placementFn != nil {
		if f := s.placementFn(); f != nil {
			facts = f
		}
	}
	body := map[string]any{
		"watch_paths":       watchPaths,
		"mount_table":       mountTable,
		"monitored_devices": devices,
		"placement":         facts,
	}
	// The verdict only; /diagnostics carries last_error, which can name the host.
	if s.platformFn != nil {
		body["platform"] = s.platformFn().Summary()
	}
	// The verdict only, not the report: /diagnostics is where the check detail
	// lives. "warn" is what tells a caller a passing report is still worth
	// fetching in full; without it a degraded probe is indistinguishable from a
	// clean one out here. Omitted entirely when preflight never ran — that is
	// the field callers read to decide whether a verdict exists at all.
	if s.compat != nil {
		body["compat"] = map[string]any{
			"ok":   s.compat.OK,
			"warn": s.compat.HasWarnings(),
		}
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(body) //nolint:errcheck
}

// handleMetrics serves the event-buffer counters as JSON.
//
// Ungated in diagnostic mode — a probe that failed preflight has an empty
// buffer, and saying so is more useful than a 503. Authenticated, for
// consistency with every route but /health.
func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{ //nolint:errcheck
		"event_buffer_size":     s.buf.Count(),
		"event_buffer_capacity": s.buf.Capacity(),
		"dropped_events":        s.buf.Dropped(),
	})
}

// handleDiagnostics serves the full preflight report.
//
// Authenticated (it is not in authMiddleware's exempt list), because the report
// carries host binary names, versions and command stderr — a meaningfully
// richer disclosure than the compat verdict on /info.
func (s *Server) handleDiagnostics(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	// Preflight never ran: an empty passing report, not an error. The schema has
	// no "unevaluated" state, and /info omits its compat block in exactly this
	// case, which is what callers read to tell the two apart.
	body := map[string]any{"ok": true, "checks": []preflight.Check{}}
	if s.compat != nil {
		body["ok"] = s.compat.OK
		body["checks"] = s.compat.Checks
	}
	if s.platformFn != nil {
		body["platform"] = s.platformFn()
	}
	json.NewEncoder(w).Encode(body) //nolint:errcheck
}

// Ungated in diagnostic mode: once blkid is gone (#241) an unconfigured
// platform is why the probe has nothing to report, so the route that fixes it
// must not sit behind the failure. Write-only — there is no GET.
func (s *Server) handlePlatformCredential(w http.ResponseWriter, r *http.Request) {
	if s.setCredential == nil {
		writeError(w, http.StatusServiceUnavailable, "this probe has no platform transport")
		return
	}
	var body struct {
		Host          string `json:"host"`
		Username      string `json:"username"`
		APIKey        string `json:"api_key"`
		TLSSkipVerify *bool  `json:"tls_skip_verify"`
		AuthMechanism string `json:"auth_mechanism"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10)).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return
	}
	cfg := platform.Config{
		Host:          strings.TrimSpace(body.Host),
		Username:      strings.TrimSpace(body.Username),
		Key:           platform.Secret(body.APIKey),
		TLSSkipVerify: true,
		Mechanism:     platform.Mechanism(strings.ToLower(strings.TrimSpace(body.AuthMechanism))),
	}
	if body.TLSSkipVerify != nil {
		cfg.TLSSkipVerify = *body.TLSSkipVerify
	}
	if cfg.Mechanism == "" {
		cfg.Mechanism = platform.MechAuto
	}
	if err := s.setCredential(cfg); err != nil {
		// Never echo the request back; the body carried the key. Validation
		// names env vars, which is right for the env path and wrong here.
		writeError(w, http.StatusBadRequest, credentialFieldNames.Replace(err.Error()))
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// credentialFieldNames rewrites Config.Validate's env-var names as the JSON
// fields a PUT /platform/credential caller actually sent.
var credentialFieldNames = strings.NewReplacer(
	"PLATFORM_HOST", "host",
	"PLATFORM_API_USER", "username",
	"PLATFORM_API_KEY", "api_key",
	"PLATFORM_AUTH_MECH", "auth_mechanism",
)

func writeError(w http.ResponseWriter, code int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]any{"error": detail}) //nolint:errcheck
}

// isRotational reports whether devPath (/dev/sdX) is a spinning HDD by
// reading /sys/block/<name>/queue/rotational. Returns true on read errors
// (fail-open: unreadable means assume HDD rather than silently drop it).
func isRotational(devPath string) bool {
	return isRotationalSys(devPath, "/sys/block")
}

func isRotationalSys(devPath, sysBlock string) bool {
	name := filepath.Base(devPath)
	data, err := os.ReadFile(filepath.Join(sysBlock, name, "queue/rotational"))
	if err != nil {
		return true
	}
	return strings.TrimSpace(string(data)) == "1"
}

func isAllowedPath(path string, watchPaths []string) bool {
	for _, wp := range watchPaths {
		if path == wp || strings.HasPrefix(path, wp+"/") {
			return true
		}
	}
	return false
}
