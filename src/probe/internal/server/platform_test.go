package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

const testAPIKey = "9-notarealkeyjustatestvalue"

func connectedStatus() platform.Status {
	now := time.Date(2026, 8, 30, 12, 0, 0, 0, time.UTC)
	return platform.Status{
		State:         platform.StateConnected,
		URI:           "wss://mynas.example/api/current",
		Username:      "spinwatch",
		KeyConfigured: true,
		TLSSkipVerify: true,
		Mechanism:     platform.MechPlain,
		LastConnected: &now,
		Capabilities: map[string]platform.Capability{
			"disk.query":         platform.CapAvailable,
			"zfs.resource.query": platform.CapUnavailable,
		},
	}
}

func doPut(t *testing.T, h http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPut, path, strings.NewReader(body))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func TestInfoCarriesPlatformSummary(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus, func(platform.Config) error { return nil }, nil)

	var body struct {
		Platform *struct {
			State         string   `json:"state"`
			KeyConfigured bool     `json:"key_configured"`
			Mechanism     string   `json:"auth_mechanism"`
			Capabilities  []string `json:"capabilities"`
		} `json:"platform"`
	}
	w := doGet(t, s.Handler(), "/info")
	mustDecodeJSON(t, w, &body)

	if body.Platform == nil {
		t.Fatal("/info omitted the platform block")
	}
	if body.Platform.State != "connected" || !body.Platform.KeyConfigured {
		t.Fatalf("platform = %+v", *body.Platform)
	}
	if len(body.Platform.Capabilities) != 1 || body.Platform.Capabilities[0] != "disk.query" {
		t.Errorf("capabilities = %v, want only the available ones", body.Platform.Capabilities)
	}
	if strings.Contains(w.Body.String(), "mynas.example") {
		t.Error("/info must not carry the URI; that detail is /diagnostics'")
	}
}

// Absent ("cannot report") is not "disabled" ("no key yet").
func TestInfoOmitsPlatformBlockWithoutATransport(t *testing.T) {
	w := doGet(t, buildServer(defaultOpts()).Handler(), "/info")
	var body map[string]any
	mustDecodeJSON(t, w, &body)
	if _, ok := body["platform"]; ok {
		t.Error("platform block present on a server with no transport")
	}
}

func TestDiagnosticsCarriesPlatformDetailAlongsideThePreflightReport(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(passingReport())
	s.SetPlatform(connectedStatus, func(platform.Config) error { return nil }, nil)

	var body struct {
		OK       bool                    `json:"ok"`
		Checks   []struct{ Name string } `json:"checks"`
		Platform *struct {
			State        string            `json:"state"`
			URI          string            `json:"uri"`
			Capabilities map[string]string `json:"capabilities"`
		} `json:"platform"`
	}
	mustDecodeJSON(t, doGet(t, s.Handler(), "/diagnostics"), &body)

	// The report's own shape is the existing contract and must survive.
	if !body.OK || len(body.Checks) != 1 || body.Checks[0].Name != "zfs" {
		t.Fatalf("preflight report changed shape: %+v", body)
	}
	if body.Platform == nil {
		t.Fatal("/diagnostics omitted the platform block")
	}
	if body.Platform.URI != "wss://mynas.example/api/current" {
		t.Errorf("uri = %q", body.Platform.URI)
	}
	if body.Platform.Capabilities["zfs.resource.query"] != "unavailable" {
		t.Errorf("capabilities = %v", body.Platform.Capabilities)
	}
}

func TestPlatformRoutesNeverReturnTheKey(t *testing.T) {
	var stored platform.Config
	s := buildServer(defaultOpts())
	s.SetPlatform(
		func() platform.Status {
			st := connectedStatus()
			st.Username = stored.Username
			return st
		},
		func(c platform.Config) error { stored = c; return nil },
		nil,
	)
	h := s.Handler()

	body := `{"host":"mynas.example","username":"spinwatch","api_key":"` + testAPIKey + `"}`
	if w := doPut(t, h, "/platform/credential", body); w.Code != http.StatusNoContent {
		t.Fatalf("PUT status = %d: %s", w.Code, w.Body.String())
	}
	if stored.Key.Reveal() != testAPIKey {
		t.Fatalf("key was not installed: %+v", stored)
	}

	for _, path := range []string{"/info", "/diagnostics"} {
		w := doGet(t, h, path)
		if bytes.Contains(w.Body.Bytes(), []byte(testAPIKey)) {
			t.Errorf("%s returned the key: %s", path, w.Body.String())
		}
	}
}

func TestPlatformCredentialDefaults(t *testing.T) {
	var stored platform.Config
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus, func(c platform.Config) error { stored = c; return nil }, nil)

	body := `{"host":"mynas.example","username":"spinwatch","api_key":"` + testAPIKey + `"}`
	doPut(t, s.Handler(), "/platform/credential", body)

	// Self-signed cert: unspecified means skip, or no default install connects.
	if !stored.TLSSkipVerify {
		t.Error("TLSSkipVerify should default to true")
	}
	if stored.Mechanism != platform.MechAuto {
		t.Errorf("mechanism = %q, want auto", stored.Mechanism)
	}
}

func TestPlatformCredentialRejections(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus, func(c platform.Config) error { return c.Validate() }, nil)
	h := s.Handler()

	for _, tc := range []struct {
		name, body string
	}{
		{"malformed json", `{`},
		{"missing username", `{"host":"mynas.example","api_key":"` + testAPIKey + `"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := doPut(t, h, "/platform/credential", tc.body)
			if w.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400", w.Code)
			}
			// The request body carried the key.
			if strings.Contains(w.Body.String(), testAPIKey) {
				t.Errorf("rejection echoed the key: %s", w.Body.String())
			}
		})
	}
}

func TestPlatformCredentialWorksInDiagnosticMode(t *testing.T) {
	var installed bool
	s := buildServer(defaultOpts())
	s.SetPreflight(failingReport())
	s.SetPlatform(connectedStatus, func(platform.Config) error { installed = true; return nil }, nil)

	body := `{"host":"mynas.example","username":"spinwatch","api_key":"` + testAPIKey + `"}`
	if w := doPut(t, s.Handler(), "/platform/credential", body); w.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", w.Code)
	}
	if !installed {
		t.Error("credential was not installed in diagnostic mode")
	}
}

func TestPlatformCredentialWithoutATransport(t *testing.T) {
	w := doPut(t, buildServer(defaultOpts()).Handler(), "/platform/credential", `{}`)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", w.Code)
	}
}

func TestPlatformRoutesRequireAuthOnTheDebugPort(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "probe-key"
	s := buildServer(opts)
	s.SetPlatform(connectedStatus, func(platform.Config) error { return nil }, nil)

	// authMiddleware wraps the mux only on the TCP listener.
	h := s.authMiddleware(s.Handler())
	req := httptest.NewRequest(http.MethodPut, "/platform/credential", strings.NewReader(`{}`))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", w.Code)
	}
}

func TestSummaryCapabilitiesAreAlwaysAnArray(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPlatform(func() platform.Status { return platform.Status{State: platform.StateDisabled} },
		func(platform.Config) error { return nil }, nil)

	w := doGet(t, s.Handler(), "/info")
	var raw map[string]json.RawMessage
	mustDecodeJSON(t, w, &raw)
	if !strings.Contains(string(raw["platform"]), `"capabilities":[]`) {
		t.Errorf("platform = %s", raw["platform"])
	}
}

// authMiddleware waves everything through when no API key is set, which is the
// compose default. That is tolerable for reads; it is not for a route that
// accepts a credential and can repoint the transport at another host.
func TestCredentialRouteRefusedOnUnauthenticatedTCP(t *testing.T) {
	var installed bool
	s := buildServer(defaultOpts()) // no apiKey
	s.SetPlatform(connectedStatus, func(platform.Config) error { installed = true; return nil }, nil)

	tcp := s.authMiddleware(s.guardCredentialRoute(s.Handler()))
	body := `{"host":"mynas.example","username":"spinwatch","api_key":"` + testAPIKey + `"}`
	w := doPut(t, tcp, "/platform/credential", body)
	if w.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", w.Code)
	}
	if installed {
		t.Fatal("credential installed over an unauthenticated TCP listener")
	}
	if strings.Contains(w.Body.String(), testAPIKey) {
		t.Errorf("refusal echoed the key: %s", w.Body.String())
	}

	// Reads on the same listener are unaffected.
	if got := doGet(t, tcp, "/info"); got.Code != http.StatusOK {
		t.Errorf("/info status = %d", got.Code)
	}
	// And the Unix socket, where file permissions are the control, still works.
	if got := doPut(t, s.Handler(), "/platform/credential", body); got.Code != http.StatusNoContent {
		t.Errorf("socket status = %d, want 204", got.Code)
	}
}

func TestCredentialRejectionNamesJSONFields(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus, func(c platform.Config) error { return c.Validate() }, nil)

	w := doPut(t, s.Handler(), "/platform/credential",
		`{"host":"mynas.example","api_key":"`+testAPIKey+`"}`)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d", w.Code)
	}
	if !strings.Contains(w.Body.String(), "username") {
		t.Errorf("body = %s, want the JSON field name", w.Body.String())
	}
	if strings.Contains(w.Body.String(), "PLATFORM_") {
		t.Errorf("body = %s, want no env-var names", w.Body.String())
	}
}

// PLATFORM_AUTH_MECH accepts any case; the HTTP field must too.
func TestCredentialAuthMechanismIsNormalised(t *testing.T) {
	var stored platform.Config
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus, func(c platform.Config) error {
		stored = c
		return c.Validate()
	}, nil)

	w := doPut(t, s.Handler(), "/platform/credential",
		`{"host":" mynas.example ","username":" spinwatch ","api_key":"`+testAPIKey+`","auth_mechanism":"SCRAM"}`)
	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	if stored.Mechanism != platform.MechSCRAM {
		t.Errorf("mechanism = %q, want scram", stored.Mechanism)
	}
	if stored.Host != "mynas.example" || stored.Username != "spinwatch" {
		t.Errorf("untrimmed: %+v", stored)
	}
}

func doPostBody(t *testing.T, h http.Handler, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func TestValidateAnswersWithoutInstalling(t *testing.T) {
	installed := false
	s := buildServer(defaultOpts())
	s.SetPlatform(
		connectedStatus,
		func(platform.Config) error { installed = true; return nil },
		func(_ context.Context, c platform.Config) platform.Verdict {
			return platform.Verdict{OK: true, Code: platform.VerdictOK, Message: "connected as " + c.Username}
		},
	)

	w := doPostBody(t, s.Handler(), "/platform/credential/validate",
		`{"host":"mynas.example","username":"spinwatch","api_key":"`+testAPIKey+`"}`)

	if w.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	if installed {
		t.Fatal("validation installed the credential")
	}
	if !strings.Contains(w.Body.String(), "connected as spinwatch") {
		t.Fatalf("body = %s", w.Body.String())
	}
	if strings.Contains(w.Body.String(), testAPIKey) {
		t.Fatalf("verdict echoed the key: %s", w.Body.String())
	}
}

func TestValidateIsGuardedLikeTheCredentialRoute(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus, func(platform.Config) error { return nil },
		func(context.Context, platform.Config) platform.Verdict { return platform.Verdict{OK: true} })
	tcp := s.authMiddleware(s.guardCredentialRoute(s.Handler()))

	w := doPostBody(t, tcp, "/platform/credential/validate",
		`{"host":"mynas.example","username":"spinwatch","api_key":"`+testAPIKey+`"}`)
	if w.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 — an open TCP port must not be able to probe arbitrary hosts", w.Code)
	}
}

func TestValidateOnAProbeWithoutATransport(t *testing.T) {
	s := buildServer(defaultOpts())
	if w := doPostBody(t, s.Handler(), "/platform/credential/validate", `{}`); w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503", w.Code)
	}
}
