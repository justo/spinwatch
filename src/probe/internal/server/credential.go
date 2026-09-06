package server

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

const maxCredentialBodyBytes = 64 << 10

// handlePlatformCredential installs the TrueNAS API key core holds, without a
// probe restart (#243). Write-only — there is no GET — and ungated in
// diagnostic mode: once blkid is gone (#241) an unconfigured platform is *why*
// the probe has nothing to report, so the route that fixes it must not sit
// behind the failure.
func (s *Server) handlePlatformCredential(w http.ResponseWriter, r *http.Request) {
	if s.setCredential == nil {
		writeError(w, http.StatusServiceUnavailable, "this probe has no platform transport")
		return
	}
	cfg, ok := decodeCredential(w, r)
	if !ok {
		return
	}
	if err := s.setCredential(cfg); err != nil {
		// Never echo the request back; the body carried the key.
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

// handlePlatformValidate answers for a candidate key without installing it, so
// setup can name the actual problem instead of "invalid key" (#243). It dials
// on its own connection, so a live credential keeps working through a failed
// attempt to replace it.
func (s *Server) handlePlatformValidate(w http.ResponseWriter, r *http.Request) {
	if s.validateCred == nil {
		writeError(w, http.StatusServiceUnavailable, "this probe has no platform transport")
		return
	}
	cfg, ok := decodeCredential(w, r)
	if !ok {
		return
	}
	verdict := s.validateCred(r.Context(), cfg)
	verdict.Message = credentialFieldNames.Replace(verdict.Message)
	writeJSON(w, verdict)
}

func decodeCredential(w http.ResponseWriter, r *http.Request) (platform.Config, bool) {
	var body struct {
		Host          string `json:"host"`
		Username      string `json:"username"`
		APIKey        string `json:"api_key"`
		TLSSkipVerify *bool  `json:"tls_skip_verify"`
		AuthMechanism string `json:"auth_mechanism"`
	}
	reader := http.MaxBytesReader(w, r.Body, maxCredentialBodyBytes)
	if err := json.NewDecoder(reader).Decode(&body); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body")
		return platform.Config{}, false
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
	return cfg, true
}
