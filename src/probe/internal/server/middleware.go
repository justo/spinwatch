package server

import (
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"strings"
)

// authMiddleware guards the TCP listener: every route but /health needs the API
// key, as Authorization: Bearer <key> or X-API-Key: <key>. With no key
// configured nothing passes, so the listener can never serve the API open
// (#480); the Unix socket does not go through this, 0600 being its control.
func (s *Server) authMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			next.ServeHTTP(w, r)
			return
		}
		bearer, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if s.keyMatches(bearer) || s.keyMatches(r.Header.Get("X-API-Key")) {
			next.ServeHTTP(w, r)
			return
		}
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	})
}

func (s *Server) keyMatches(presented string) bool {
	if s.apiKey == "" || presented == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(presented), []byte(s.apiKey)) == 1
}

// gated 503s a functional endpoint in diagnostic mode or while pool membership
// is unknown: an empty 200 cannot be told apart from a NAS with no drives.
func (s *Server) gated(handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if compat := s.compat.Load(); compat != nil && !compat.OK {
			writeUnavailable(w, map[string]any{
				"error":         "unmet dependencies",
				"detail":        "the probe is running in diagnostic mode; see GET /diagnostics",
				"failed_checks": compat.Failures(),
			})
			return
		}
		if s.readyFn != nil && !s.readyFn() {
			writeUnavailable(w, map[string]any{
				"error":  "discovery pending",
				"detail": "pool membership has not been read from middlewared yet; see discovery on GET /info",
			})
			return
		}
		handler(w, r)
	}
}

func writeUnavailable(w http.ResponseWriter, body map[string]any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)
	json.NewEncoder(w).Encode(body) //nolint:errcheck
}

func writeJSON(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(body) //nolint:errcheck
}

func writeError(w http.ResponseWriter, code int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]any{"error": detail}) //nolint:errcheck
}
