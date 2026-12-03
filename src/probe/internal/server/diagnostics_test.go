package server

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/preflight"
)

func failingReport() preflight.Report {
	return preflight.Report{
		OK: false,
		Checks: []preflight.Check{
			{Name: "zfs", Required: ">=2.3.0", Found: "", Status: preflight.StatusFail,
				Detail: "the host does not provide zfs"},
			{Name: "hdparm", Required: "present", Found: "9.65", Status: preflight.StatusOK},
		},
	}
}

func passingReport() preflight.Report {
	return preflight.Report{
		OK: true,
		Checks: []preflight.Check{
			{Name: "zfs", Required: ">=2.3.0", Found: "2.3.2", Status: preflight.StatusOK},
		},
	}
}

// Every route that would otherwise return a well-formed empty result must 503
// instead. An empty /drives is indistinguishable from a NAS with no drives,
// which is the confusion diagnostic mode exists to prevent.
func TestDiagnosticMode_FunctionalEndpointsReturn503(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(failingReport())
	h := s.Handler()

	gated := []string{
		"/drives",
		"/pools",
		"/events/query?woken_at=2026-07-13T10:00:00Z&window_seconds=60",
		"/events/drain",
		"/zfs/activity?pool=tank&lo=2026-07-13T10:00:00Z&hi=2026-07-13T10:05:00Z",
		"/zfs/txgs?pool=tank&lo=2026-07-13T10:00:00Z&hi=2026-07-13T10:05:00Z",
		"/journal/query?woken_at=2026-07-13T10:00:00Z&window_seconds=60",
	}
	for _, path := range gated {
		t.Run(path, func(t *testing.T) {
			w := doGet(t, h, path)
			if w.Code != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503", w.Code)
			}
			var body struct {
				Error        string   `json:"error"`
				FailedChecks []string `json:"failed_checks"`
			}
			mustDecodeJSON(t, w, &body)
			if body.Error != "unmet dependencies" {
				t.Errorf("error = %q, want %q", body.Error, "unmet dependencies")
			}
			// The response has to name what's broken, or the operator has to go
			// hunting for a second endpoint to learn anything.
			if len(body.FailedChecks) != 1 || body.FailedChecks[0] != "zfs" {
				t.Errorf("failed_checks = %v, want [zfs]", body.FailedChecks)
			}
		})
	}

	// POST /sleep is gated too — it would otherwise try to park a drive the
	// probe cannot even enumerate.
	req := httptest.NewRequest(http.MethodPost, "/sleep?device=/dev/sda", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("POST /sleep status = %d, want 503", w.Code)
	}
}

// The endpoints an operator needs *because* the probe is broken must keep
// working — taking them away in diagnostic mode would defeat the purpose.
func TestDiagnosticMode_DiagnosticEndpointsStayUp(t *testing.T) {
	opts := defaultOpts()
	opts.LogLevel = new(slog.LevelVar)
	s := buildServer(opts)
	s.SetPreflight(failingReport())
	h := s.Handler()

	w := doGet(t, h, "/health")
	if w.Code != http.StatusOK {
		t.Errorf("/health status = %d, want 200", w.Code)
	}

	// /info especially: the web poll loop stamps probe_last_contact from it, so
	// a 503 here would read as "unreachable" instead of "incompatible" (#88).
	w = doGet(t, h, "/info")
	if w.Code != http.StatusOK {
		t.Errorf("/info status = %d, want 200", w.Code)
	}

	w = doGet(t, h, "/metrics")
	if w.Code != http.StatusOK {
		t.Errorf("/metrics status = %d, want 200", w.Code)
	}

	w = doGet(t, h, "/diagnostics")
	if w.Code != http.StatusOK {
		t.Errorf("/diagnostics status = %d, want 200", w.Code)
	}

	// The diskstats sensor runs outside the preflight gate by design.
	w = doGet(t, h, "/diskstats/query?woken_at=1000000")
	if w.Code != http.StatusOK {
		t.Errorf("/diskstats/query status = %d, want 200", w.Code)
	}

	req := httptest.NewRequest(http.MethodPost, "/loglevel?level=debug", nil)
	lw := httptest.NewRecorder()
	h.ServeHTTP(lw, req)
	if lw.Code == http.StatusServiceUnavailable {
		t.Error("/loglevel must stay usable in diagnostic mode")
	}
}

// Before middlewared first answers, pool membership is unknown. A 200 with no
// drives would tell core they all vanished, so the functional routes wait.
func TestDiscoveryPending_GatesFunctionalRoutes(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(passingReport())
	var ready atomic.Bool
	s.SetReady(ready.Load)
	s.SetDiscovery(func() DiscoveryStatus { return DiscoveryStatus{} })
	h := s.Handler()
	pending := func() bool {
		t.Helper()
		var info struct {
			Discovery struct {
				Pending bool `json:"pending"`
			} `json:"discovery"`
		}
		w := doGet(t, h, "/info")
		if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil {
			t.Fatalf("/info: %v", err)
		}
		return info.Discovery.Pending
	}

	w := doGet(t, h, "/drives")
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("/drives before discovery = %d, want 503", w.Code)
	}
	if !strings.Contains(w.Body.String(), "discovery pending") {
		t.Errorf("body = %s, want it to say discovery is pending", w.Body.String())
	}
	if w := doGet(t, h, "/info"); w.Code != http.StatusOK {
		t.Errorf("/info = %d, want 200 — core stamps contact from it", w.Code)
	}
	if !pending() {
		t.Error("/info discovery.pending = false while the routes are gated")
	}

	ready.Store(true)
	if w := doGet(t, h, "/drives"); w.Code != http.StatusOK {
		t.Errorf("/drives after discovery = %d, want 200", w.Code)
	}
	if pending() {
		t.Error("/info discovery.pending = true after discovery")
	}
}

// Before the first refresh there is no timestamp to report. A zero time.Time
// serialises as 0001-01-01 under omitempty, which reads as a real (ancient) value.
func TestInfo_DiscoveryOmitsLastRefreshUntilTheFirst(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetDiscovery(func() DiscoveryStatus { return DiscoveryStatus{Stale: true} })
	if body := doGet(t, s.Handler(), "/info").Body.String(); strings.Contains(body, "last_refresh") {
		t.Errorf("/info = %s, want no last_refresh before the first refresh", body)
	}
}

// Discovery can put the probe into diagnostic mode after startup and take it
// back out, so the verdict has to be replaceable while serving.
func TestSetPreflight_ReplacesVerdictWhileServing(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(passingReport())
	h := s.Handler()

	s.SetPreflight(failingReport())
	if w := doGet(t, h, "/drives"); w.Code != http.StatusServiceUnavailable {
		t.Errorf("/drives after a failing verdict = %d, want 503", w.Code)
	}
	s.SetPreflight(passingReport())
	if w := doGet(t, h, "/drives"); w.Code != http.StatusOK {
		t.Errorf("/drives after recovery = %d, want 200", w.Code)
	}
}

// Liveness must not flip. An orchestrator reading /health would restart the
// container, killing the one process able to explain the fault.
func TestHealth_StaysUpInDiagnosticMode(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(failingReport())

	if w := doGet(t, s.Handler(), "/health"); w.Code != http.StatusOK {
		t.Errorf("/health = %d, want 200 — it is liveness, not correctness", w.Code)
	}
}

// The compat verdict lives on /info since #88, and it must still say the probe
// failed preflight while /info itself keeps answering.
func TestInfo_CompatFalseInDiagnosticMode(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(failingReport())

	var body struct {
		Compat *struct {
			OK bool `json:"ok"`
		} `json:"compat"`
	}
	mustDecodeJSON(t, doGet(t, s.Handler(), "/info"), &body)

	if body.Compat == nil {
		t.Fatal("/info should carry a compat block once preflight has run")
	}
	if body.Compat.OK {
		t.Error("compat.ok should be false when preflight failed")
	}
}

// /info carries the verdict and nothing else — no binary names, versions or
// stderr. Those stay on /diagnostics even though both routes are authenticated:
// the verdict is all a caller needs to decide whether to fetch the detail.
func TestInfo_CompatCarriesOnlyTheBoolean(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(failingReport())

	var body map[string]any
	mustDecodeJSON(t, doGet(t, s.Handler(), "/info"), &body)

	compat, ok := body["compat"].(map[string]any)
	if !ok {
		t.Fatalf("compat = %v, want an object", body["compat"])
	}
	if len(compat) != 2 {
		t.Errorf("compat has %d keys (%v), want exactly two: ok, warn", len(compat), compat)
	}
	for _, key := range []string{"ok", "warn"} {
		if _, isBool := compat[key].(bool); !isBool {
			t.Errorf("compat.%s = %v, want a bool", key, compat[key])
		}
	}
	if _, exists := compat["checks"]; exists {
		t.Error("compat must not carry the check list — that is /diagnostics' job")
	}

	// Belt and braces: the whole payload must not mention a host binary.
	raw, _ := json.Marshal(body)
	for _, leak := range []string{"zfs", "hdparm", "does not provide", "2.3.0"} {
		if strings.Contains(string(raw), leak) {
			t.Errorf("/info payload leaks %q: %s", leak, raw)
		}
	}
}

func TestDiagnostics_ServesFullReport(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(failingReport())

	var got preflight.Report
	mustDecodeJSON(t, doGet(t, s.Handler(), "/diagnostics"), &got)

	if got.OK {
		t.Error("report ok should be false")
	}
	if len(got.Checks) != 2 {
		t.Fatalf("got %d checks, want 2", len(got.Checks))
	}
	if got.Checks[0].Detail == "" {
		t.Error("detail must survive serialisation — it is what the UI renders")
	}
}

// /health is the only exempt route. Everything else — including /info and
// /metrics, which carry host paths, dataset names and device names — must sit
// behind the API key when one is configured.
func TestDiagnostics_RequiresAuth(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "secret"
	s := buildServer(opts)
	s.SetPreflight(failingReport())
	h := s.authMiddleware(s.Handler())

	if w := doGet(t, h, "/diagnostics"); w.Code != http.StatusUnauthorized {
		t.Errorf("unauthenticated /diagnostics = %d, want 401", w.Code)
	}
	if w := doGet(t, h, "/info"); w.Code != http.StatusUnauthorized {
		t.Errorf("unauthenticated /info = %d, want 401", w.Code)
	}
	if w := doGet(t, h, "/metrics"); w.Code != http.StatusUnauthorized {
		t.Errorf("unauthenticated /metrics = %d, want 401", w.Code)
	}
	// /health stays exempt so liveness probes keep working without credentials.
	if w := doGet(t, h, "/health"); w.Code != http.StatusOK {
		t.Errorf("unauthenticated /health = %d, want 200", w.Code)
	}

	req := httptest.NewRequest(http.MethodGet, "/diagnostics", nil)
	req.Header.Set("Authorization", "Bearer secret")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Errorf("authenticated /diagnostics = %d, want 200", w.Code)
	}
}

// A passing report must not gate anything.
func TestPassingReport_DoesNotGate(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(passingReport())

	if w := doGet(t, s.Handler(), "/drives"); w.Code != http.StatusOK {
		t.Errorf("/drives = %d, want 200", w.Code)
	}
}

// A server that never had preflight attached must behave exactly as before —
// no gating, and no compat block implying a verdict that was never reached.
func TestNoPreflight_BehavesAsBefore(t *testing.T) {
	s := buildServer(defaultOpts())

	if w := doGet(t, s.Handler(), "/drives"); w.Code != http.StatusOK {
		t.Errorf("/drives = %d, want 200", w.Code)
	}

	var body map[string]any
	mustDecodeJSON(t, doGet(t, s.Handler(), "/info"), &body)
	if _, exists := body["compat"]; exists {
		t.Error("compat must be absent when preflight never ran")
	}
}

// A report that passes but is degraded must be distinguishable on /info, or
// the web service never learns to fetch the detail and the operator never hears
// that (say) journalctl is missing.
func TestInfo_WarnOnlyReportIsVisible(t *testing.T) {
	s := buildServer(defaultOpts())
	s.SetPreflight(preflight.Report{
		OK: true,
		Checks: []preflight.Check{
			{Name: "zfs", Status: preflight.StatusOK},
			{Name: "journalctl", Status: preflight.StatusWarn, Detail: "the host does not provide journalctl"},
		},
	})

	var body struct {
		Compat struct {
			OK   bool `json:"ok"`
			Warn bool `json:"warn"`
		} `json:"compat"`
	}
	mustDecodeJSON(t, doGet(t, s.Handler(), "/info"), &body)

	if !body.Compat.OK {
		t.Error("a warn-only report is still OK")
	}
	if !body.Compat.Warn {
		t.Error("compat.warn should be true when a check is degraded")
	}

	// …and it must not gate anything.
	if w := doGet(t, s.Handler(), "/drives"); w.Code != http.StatusOK {
		t.Errorf("/drives = %d, want 200 — warnings do not gate", w.Code)
	}
}

func TestInfo_AdvertisesPowerPollMethod(t *testing.T) {
	var body struct {
		PowerPoll string `json:"power_poll"`
	}
	mustDecodeJSON(t, doGet(t, buildServer(defaultOpts()).Handler(), "/info"), &body)
	if body.PowerPoll != "check_power_mode" {
		t.Errorf("power_poll = %q, want check_power_mode", body.PowerPoll)
	}
}
