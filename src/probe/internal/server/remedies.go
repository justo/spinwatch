package server

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/remedies"
)

const (
	maxRemedyBodyBytes = 64 << 10
	// With a 10s lost-reply lookup per entry, still under core's 150s REMEDY_ACTION_TIMEOUT_MS.
	remedyActionTimeout = 100 * time.Second
)

// Ungated: undo must work in diagnostic mode, and neither route reads a drive.
// A result is 200 whatever its code, since a half-done apply still carries the
// ids core must record; only a request that could not be read is an HTTP error.
func (s *Server) handleRemedyAction(w http.ResponseWriter, r *http.Request) {
	if s.remedies == nil {
		writeError(w, http.StatusNotFound, "this probe cannot apply remedies")
		return
	}
	var req remedies.Request
	if !decodeStrict(w, r, &req) {
		return
	}
	// Detached: a client hanging up mid-apply must not cancel the calls after a
	// create, which would leave entries on the NAS that core never records (#528).
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), remedyActionTimeout)
	defer cancel()
	res := s.remedies.Run(ctx, req)
	if res.Code == remedies.CodeBusy {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		json.NewEncoder(w).Encode(res) //nolint:errcheck
		return
	}
	writeJSON(w, res)
}

func (s *Server) handleRemedyValidate(w http.ResponseWriter, r *http.Request) {
	if s.remedies == nil {
		writeError(w, http.StatusNotFound, "this probe cannot apply remedies")
		return
	}
	var cred remedies.Credential
	if !decodeStrict(w, r, &cred) {
		return
	}
	writeJSON(w, s.remedies.Validate(r.Context(), cred))
}

func (s *Server) handleUpdateDisks(w http.ResponseWriter, r *http.Request) {
	if s.remedies == nil {
		writeError(w, http.StatusNotFound, "this probe cannot change drive settings")
		return
	}
	var req remedies.DisksRequest
	if !decodeStrict(w, r, &req) {
		return
	}
	// Detached for the same reason as a remedy: a hang-up must not stop half way.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), remedyActionTimeout)
	defer cancel()
	writeJSON(w, s.remedies.UpdateDisks(ctx, req))
}

func decodeStrict(w http.ResponseWriter, r *http.Request, out any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRemedyBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	return true
}
