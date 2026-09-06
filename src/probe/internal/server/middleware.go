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
		next.ServeHTTP(w, r)
	})
}

// gated makes a functional endpoint return 503 in diagnostic mode. Serving the
// handler anyway is what this exists to prevent: with discovery and the sensors
// never started, every one of them would return a perfectly well-formed empty
// result, which the web service cannot tell apart from "the NAS genuinely has
// no drives".
func (s *Server) gated(handler http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.diagnosticMode() {
			handler(w, r)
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

func writeJSON(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(body) //nolint:errcheck
}

func writeError(w http.ResponseWriter, code int, detail string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(map[string]any{"error": detail}) //nolint:errcheck
}
