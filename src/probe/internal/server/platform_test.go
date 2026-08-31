package server

import (
	"bytes"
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

// /info carries the verdict and the capability set; the detail that can name a
// host stays on /diagnostics, the same split preflight already uses.
func TestInfoCarriesPlatformSummary(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus, func(platform.Config) error { return nil })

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

// Absent is not the same as "disabled": a probe with no transport cannot report,
// and a caller has to be able to tell that apart from one reporting no key.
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
	s.SetPlatform(connectedStatus, func(platform.Config) error { return nil })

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

// Nothing this probe serves may return the key, on either route.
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
	s.SetPlatform(connectedStatus, func(c platform.Config) error { stored = c; return nil })

	body := `{"host":"mynas.example","username":"spinwatch","api_key":"` + testAPIKey + `"}`
	doPut(t, s.Handler(), "/platform/credential", body)

	// TrueNAS ships a self-signed certificate, so an unspecified flag means
	// skip, not verify — otherwise every default install fails to connect.
	if !stored.TLSSkipVerify {
		t.Error("TLSSkipVerify should default to true")
	}
	if stored.Mechanism != platform.MechAuto {
		t.Errorf("mechanism = %q, want auto", stored.Mechanism)
	}
}

func TestPlatformCredentialRejections(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus, func(c platform.Config) error { return c.Validate() })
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
			// The request body carried the key; the rejection must not echo it.
			if strings.Contains(w.Body.String(), testAPIKey) {
				t.Errorf("rejection echoed the key: %s", w.Body.String())
			}
		})
	}
}

// An unconfigured platform is the reason a probe has nothing to report once
// blkid is gone, so the route that fixes it cannot sit behind that failure.
func TestPlatformCredentialWorksInDiagnosticMode(t *testing.T) {
	var installed bool
	s := buildServer(defaultOpts())
	s.SetPreflight(failingReport())
	s.SetPlatform(connectedStatus, func(platform.Config) error { installed = true; return nil })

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
	opts.apiKey = "probe-key"
	s := buildServer(opts)
	s.SetPlatform(connectedStatus, func(platform.Config) error { return nil })

	// authMiddleware wraps the mux only on the TCP listener; exercise it the
	// same way the rest of the suite does.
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
		func(platform.Config) error { return nil })

	w := doGet(t, s.Handler(), "/info")
	var raw map[string]json.RawMessage
	mustDecodeJSON(t, w, &raw)
	if !strings.Contains(string(raw["platform"]), `"capabilities":[]`) {
		t.Errorf("platform = %s", raw["platform"])
	}
}
