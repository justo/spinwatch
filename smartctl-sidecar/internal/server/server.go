// Package server serves smartctl queries over a Unix socket.
//
// Routes:
//
//	GET /state?device=/dev/sda      — current power state
//	GET /inventory?device=/dev/sda  — drive identity (model + serial)
//	GET /pools                      — device→pool map from blkid
//	GET /health                     — liveness check + allowed devices
//
// Security: device paths are validated against a regex and optional allowlist.
// Socket is created with 0600 permissions.
package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"os"
	"regexp"
	"time"

	"github.com/justo/spinwatch/smartctl-sidecar/internal/smartctl"
)

// devRE matches safe /dev/sdX-style paths. Prevents path traversal.
var devRE = regexp.MustCompile(`^/dev/[a-z][a-z0-9]*$`)

// Server serves smartctl queries over a Unix socket.
type Server struct {
	allowlist  map[string]bool
	stateFn    smartctl.StateFn
	inventFn   smartctl.InventoryFn
	poolsFn    func() map[string]string
	standbyFn  smartctl.StandbyFn
	log        *slog.Logger
}

// New creates a Server. devices is an optional allowlist of permitted device paths;
// pass nil or empty to allow any device that matches the /dev/sdX regex.
func New(
	devices []string,
	stateFn smartctl.StateFn,
	inventFn smartctl.InventoryFn,
	poolsFn func() map[string]string,
	standbyFn smartctl.StandbyFn,
	log *slog.Logger,
) *Server {
	allowlist := make(map[string]bool, len(devices))
	for _, d := range devices {
		allowlist[d] = true
	}
	return &Server{
		allowlist: allowlist,
		stateFn:   stateFn,
		inventFn:  inventFn,
		poolsFn:   poolsFn,
		standbyFn: standbyFn,
		log:       log,
	}
}

// Handler returns the HTTP mux (useful for testing without a real socket).
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /state", s.handleState)
	mux.HandleFunc("GET /inventory", s.handleInventory)
	mux.HandleFunc("GET /pools", s.handlePools)
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("POST /sleep", s.handleSleep)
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

	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		srv.Shutdown(shutCtx) //nolint:errcheck
	}()

	s.log.Info("smartctl-sidecar listening", "socket", socketPath)
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		return err
	}
	_ = os.Remove(socketPath)
	return nil
}

func (s *Server) handleState(w http.ResponseWriter, r *http.Request) {
	device := r.URL.Query().Get("device")
	if !validDevice(device, s.allowlist) {
		if !devRE.MatchString(device) {
			http.Error(w, "invalid device path", http.StatusBadRequest)
			return
		}
		http.Error(w, "device not in allowlist", http.StatusForbidden)
		return
	}

	state, err := s.stateFn(device)
	if err != nil {
		s.log.Warn("state query failed", "device", device, "err", err)
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"raw_state": state}) //nolint:errcheck
}

func (s *Server) handleInventory(w http.ResponseWriter, r *http.Request) {
	device := r.URL.Query().Get("device")
	if !validDevice(device, s.allowlist) {
		if !devRE.MatchString(device) {
			http.Error(w, "invalid device path", http.StatusBadRequest)
			return
		}
		http.Error(w, "device not in allowlist", http.StatusForbidden)
		return
	}

	info, err := s.inventFn(device)
	if err != nil {
		s.log.Warn("inventory query failed", "device", device, "err", err)
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(info) //nolint:errcheck
}

func (s *Server) handlePools(w http.ResponseWriter, r *http.Request) {
	pools := s.poolsFn()
	if pools == nil {
		pools = map[string]string{}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(pools) //nolint:errcheck
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	allowed := make([]string, 0, len(s.allowlist))
	for d := range s.allowlist {
		allowed = append(allowed, d)
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{ //nolint:errcheck
		"ok":              true,
		"allowed_devices": allowed,
	})
}

func (s *Server) handleSleep(w http.ResponseWriter, r *http.Request) {
	device := r.URL.Query().Get("device")
	if !validDevice(device, s.allowlist) {
		if !devRE.MatchString(device) {
			http.Error(w, "invalid device path", http.StatusBadRequest)
			return
		}
		http.Error(w, "device not in allowlist", http.StatusForbidden)
		return
	}

	if s.standbyFn == nil {
		http.Error(w, "standby not supported", http.StatusNotImplemented)
		return
	}

	if err := s.standbyFn(device); err != nil {
		s.log.Warn("standby failed", "device", device, "err", err)
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(`{"ok":true}`)) //nolint:errcheck
}

// validDevice checks that (1) the path matches the /dev/sdX regex (prevents
// path traversal), and (2) if an allowlist is configured, the device is in it.
func validDevice(device string, allowlist map[string]bool) bool {
	if !devRE.MatchString(device) {
		return false
	}
	if len(allowlist) == 0 {
		return true // no allowlist = allow any valid /dev/sdX
	}
	return allowlist[device]
}
