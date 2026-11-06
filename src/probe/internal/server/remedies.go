package server

import (
	"encoding/json"
	"net/http"

	"github.com/justo/spinwatch/src/probe/internal/remedies"
)

const maxRemedyBodyBytes = 64 << 10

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
	res := s.remedies.Run(r.Context(), req)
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

func decodeStrict(w http.ResponseWriter, r *http.Request, out any) bool {
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxRemedyBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(out); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return false
	}
	return true
}
