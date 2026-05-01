// Package server serves fatrace events over a Unix socket.
//
// Routes (Unix socket only):
//
//	POST /query   — query events around a wake time
//	GET  /health  — buffer stats + watch paths (also served on optional TCP debug port)
//
// Security:
//   - Paths in query requests must be equal to or sub-paths of configured watchPaths.
//   - Window is capped at 300 seconds to prevent large responses.
//   - Socket is created with 0600 permissions.
package server

import (
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/justo/spinwatch/fatrace-sidecar/internal/fatrace"
)

const maxWindowSeconds = 300

// QueryRequest is the JSON body for POST /query.
type QueryRequest struct {
	WokenAt       int64    `json:"woken_at"`       // unix seconds
	WindowSeconds int      `json:"window_seconds"` // capped at maxWindowSeconds; defaults to 30
	Paths         []string `json:"paths"`
}

// Server serves fatrace events over a Unix socket.
type Server struct {
	buf        *fatrace.Buffer
	watchPaths []string
	debugPort  string
	log        *slog.Logger
}

// New creates a Server with the given buffer and watch paths.
func New(buf *fatrace.Buffer, watchPaths []string, log *slog.Logger) *Server {
	return &Server{buf: buf, watchPaths: watchPaths, log: log}
}

// NewWithDebug creates a Server that also serves /health on a TCP debug port.
func NewWithDebug(buf *fatrace.Buffer, watchPaths []string, debugPort string, log *slog.Logger) *Server {
	return &Server{buf: buf, watchPaths: watchPaths, debugPort: debugPort, log: log}
}

// Handler returns the HTTP handler (useful for testing without a real socket).
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /query", s.handleQuery)
	mux.HandleFunc("GET /health", s.handleHealth)
	return mux
}

// ListenAndServe listens on socketPath, serves requests until ctx is cancelled,
// then removes the socket file.
func (s *Server) ListenAndServe(ctx context.Context, socketPath string) error {
	// Remove stale socket from a previous run.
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

	// Optional debug TCP server: /health only.
	if s.debugPort != "" {
		debugMux := http.NewServeMux()
		debugMux.HandleFunc("GET /health", s.handleHealth)
		debugSrv := &http.Server{
			Addr:    "0.0.0.0:" + s.debugPort,
			Handler: debugMux,
		}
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

	// Serve on Unix socket.
	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		srv.Shutdown(shutCtx) //nolint:errcheck
	}()

	s.log.Info("fatrace-sidecar listening", "socket", socketPath)
	if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
		return err
	}
	_ = os.Remove(socketPath)
	return nil
}

func (s *Server) handleQuery(w http.ResponseWriter, r *http.Request) {
	var req QueryRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "invalid JSON", http.StatusBadRequest)
		return
	}

	// Validate that all requested paths are within the watch list.
	for _, p := range req.Paths {
		if !s.isAllowedPath(p) {
			http.Error(w, "path not in watch list", http.StatusForbidden)
			return
		}
	}

	// Apply defaults and caps.
	if req.WindowSeconds <= 0 {
		req.WindowSeconds = 30
	}
	if req.WindowSeconds > maxWindowSeconds {
		req.WindowSeconds = maxWindowSeconds
	}

	wokenAt := time.Unix(req.WokenAt, 0)
	window := time.Duration(req.WindowSeconds) * time.Second
	events := s.buf.Query(wokenAt, window, req.Paths)

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(events) //nolint:errcheck
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]any{ //nolint:errcheck
		"ok":          true,
		"buffer_size": s.buf.Count(),
		"watch_paths": s.watchPaths,
	})
}

// isAllowedPath returns true if path equals one of the watch paths, or is a
// sub-path of one (i.e. starts with watchPath+"/"). This prevents the daemon
// from querying arbitrary paths on the filesystem.
func (s *Server) isAllowedPath(path string) bool {
	for _, wp := range s.watchPaths {
		if path == wp || strings.HasPrefix(path, wp+"/") {
			return true
		}
	}
	return false
}
