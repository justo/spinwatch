package server

import (
	"encoding/json"
	"net/http"
	"strings"
)

// authMiddleware enforces API key authentication when s.apiKey is set,
// accepting Authorization: Bearer <key> or X-API-Key: <key>. /health is always
// exempt so liveness probes work without credentials.
func (s *Server) authMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.apiKey == "" || r.URL.Path == "/health" {
			next.ServeHTTP(w, r)
			return
		}
		authorization := r.Header.Get("Authorization")
		bearer, isBearer := strings.CutPrefix(authorization, "Bearer ")
		if (isBearer && bearer == s.apiKey) || r.Header.Get("X-API-Key") == s.apiKey {
			next.ServeHTTP(w, r)
			return
		}
		http.Error(w, "unauthorized", http.StatusUnauthorized)
	})
}

// guardCredentialRoute refuses the credential route on the TCP listener when no
// API key is set. authMiddleware waves everything through in that case, which
// is tolerable for reads and for /sleep, but this route accepts a credential
// and can repoint the transport at another host — it must never be open. The
// Unix socket does not go through this: 0600 permissions are its control.
func (s *Server) guardCredentialRoute(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.apiKey == "" && strings.HasPrefix(r.URL.Path, "/platform/credential") {
			writeError(w, http.StatusForbidden,
				"the platform credential can only be set over the Unix socket, or with API_KEY configured")
			return
		}
		// A remedy request carries a root-equivalent key and makes the probe dial the host it names.
		if s.apiKey == "" && strings.HasPrefix(r.URL.Path, "/remedies/") {
			writeError(w, http.StatusForbidden,
				"remedy actions are served only over the Unix socket, or with API_KEY configured")
			return
		}
		next.ServeHTTP(w, r)
	})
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
