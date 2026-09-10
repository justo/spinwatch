package server

import (
	"errors"
	"net/http"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
	"github.com/justo/spinwatch/src/probe/internal/samplers"
)

// Live-validation samplers (#271), registered only when SPINWATCH_SAMPLERS=1:
// disabled, the mux has no such pattern, so there is nothing to bypass.

// DefaultSamplerRoot is where the Dockerfile puts tools/samplers.
const DefaultSamplerRoot = "/usr/local/share/spinwatch/samplers"

// SamplerRun is the result of one run. Output is returned whatever the exit
// status; Error is set only when the run could not be attempted or was cut off.
type SamplerRun struct {
	samplers.Sampler
	Output   string `json:"output"`
	Error    string `json:"error,omitempty"`
	Duration int64  `json:"duration_ms"`
}

func (s *Server) handleSamplersList(w http.ResponseWriter, r *http.Request) {
	found, err := samplers.Discover(s.samplerRoot)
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

func (s *Server) handleSamplerRun(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !samplers.ValidID(id) {
		http.Error(w, "invalid sampler id", http.StatusBadRequest)
		return
	}

	// Membership in the on-disk registry is the authorisation, not the id's
	// shape: only a script we shipped can be named, and the group comes from
	// the registry rather than the request.
	found, err := samplers.Discover(s.samplerRoot)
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
	output, runErr := hostcmd.RunSampler(s.samplerRoot, target.Group, target.ID)

	run := SamplerRun{
		Sampler:  *target,
		Output:   string(output),
		Duration: time.Since(started).Milliseconds(),
	}
	if runErr != nil && !errors.Is(runErr, hostcmd.ErrBadSamplerID) {
		run.Error = runErr.Error()
	}
	writeJSON(w, run)
}
