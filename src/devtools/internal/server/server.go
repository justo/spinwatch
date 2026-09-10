// Package server exposes the sampler registry over a Unix socket (#271).
// See src/devtools/CLAUDE.md for why this is a separate binary.
package server

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/justo/spinwatch/src/devtools/internal/run"
	"github.com/justo/spinwatch/src/devtools/internal/samplers"
)

// DefaultSamplerRoot is where the Dockerfile puts tools/samplers.
const DefaultSamplerRoot = "/usr/local/share/spinwatch/samplers"

type Server struct {
	root string
	log  *slog.Logger
}

func New(root string, log *slog.Logger) *Server {
	if root == "" {
		root = DefaultSamplerRoot
	}
	return &Server{root: root, log: log}
}

// Run is the result of one sampler run. Output is returned whatever the exit
// status; Error is set only when the run could not be attempted or was cut off.
type Run struct {
	samplers.Sampler
	Output   string `json:"output"`
	Error    string `json:"error,omitempty"`
	Duration int64  `json:"duration_ms"`
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	mux.HandleFunc("GET /samplers", s.handleList)
	mux.HandleFunc("POST /samplers/{id}/run", s.handleRun)
	return mux
}

func (s *Server) handleList(w http.ResponseWriter, _ *http.Request) {
	found, err := samplers.Discover(s.root)
	if err != nil {
		s.log.Error("sampler discovery failed", "err", err)
		http.Error(w, "sampler discovery failed", http.StatusInternalServerError)
		return
	}
	if found == nil {
		found = []samplers.Sampler{}
	}
	writeJSON(w, found)
}

func (s *Server) handleRun(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !samplers.ValidID(id) {
		http.Error(w, "invalid sampler id", http.StatusBadRequest)
		return
	}

	// Membership in the on-disk registry is the authorisation, not the id's
	// shape: only a script we shipped can be named, and the group comes from the
	// registry rather than the request.
	found, err := samplers.Discover(s.root)
	if err != nil {
		s.log.Error("sampler discovery failed", "err", err)
		http.Error(w, "sampler discovery failed", http.StatusInternalServerError)
		return
	}
	var target *samplers.Sampler
	for i := range found {
		if found[i].ID == id {
			target = &found[i]
			break
		}
	}
	if target == nil {
		http.Error(w, "no such sampler", http.StatusNotFound)
		return
	}

	s.log.Info("running sampler", "id", target.ID, "issue", target.Issue, "wakes_drives", target.WakesDrives)
	started := time.Now()
	output, runErr := run.Sampler(s.root, target.Group, target.ID)

	result := Run{
		Sampler:  *target,
		Output:   string(output),
		Duration: time.Since(started).Milliseconds(),
	}
	if runErr != nil && !errors.Is(runErr, run.ErrBadID) {
		result.Error = runErr.Error()
	}
	writeJSON(w, result)
}

func writeJSON(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(body) //nolint:errcheck
}

const shutdownGrace = 3 * time.Second

// ListenAndServe serves on socketPath until ctx is cancelled. 0600 like the
// probe's socket: only what mounts the volume can reach it.
func (s *Server) ListenAndServe(ctx context.Context, socketPath string) error {
	_ = os.Remove(socketPath)

	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		return err
	}
	if err := os.Chmod(socketPath, 0o600); err != nil {
		listener.Close() //nolint:errcheck
		return err
	}

	srv := &http.Server{Handler: s.Handler()}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(listener) }()

	select {
	case err := <-done:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		stop, cancel := context.WithTimeout(context.Background(), shutdownGrace)
		defer cancel()
		return srv.Shutdown(stop)
	}
}
