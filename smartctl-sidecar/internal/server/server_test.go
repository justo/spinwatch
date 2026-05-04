package server_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/justo/spinwatch/smartctl-sidecar/internal/server"
	"github.com/justo/spinwatch/smartctl-sidecar/internal/smartctl"
)

func newTestServer(t *testing.T, devices []string, stateFn smartctl.StateFn, inventFn smartctl.InventoryFn, poolsFn func() map[string]string, standbyFn smartctl.StandbyFn) http.Handler {
	t.Helper()
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
	srv := server.New(devices, stateFn, inventFn, poolsFn, standbyFn, log)
	return srv.Handler()
}

func TestStateEndpoint(t *testing.T) {
	h := newTestServer(t, nil,
		func(device string) (string, error) { return "STANDBY", nil },
		nil,
		nil,
		nil,
	)

	req := httptest.NewRequest(http.MethodGet, "/state?device=/dev/sda", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rr.Code, rr.Body.String())
	}

	var resp map[string]string
	json.NewDecoder(rr.Body).Decode(&resp)
	if resp["raw_state"] != "STANDBY" {
		t.Errorf("expected STANDBY, got %q", resp["raw_state"])
	}
}

func TestInventoryEndpoint(t *testing.T) {
	h := newTestServer(t, nil,
		nil,
		func(device string) (smartctl.DiskInfo, error) {
			return smartctl.DiskInfo{Device: device, Model: "HGST HDN", Serial: "ABC123"}, nil
		},
		nil,
		nil,
	)

	req := httptest.NewRequest(http.MethodGet, "/inventory?device=/dev/sdb", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rr.Code, rr.Body.String())
	}

	var info smartctl.DiskInfo
	json.NewDecoder(rr.Body).Decode(&info)
	if info.Model != "HGST HDN" || info.Serial != "ABC123" {
		t.Errorf("unexpected inventory: %+v", info)
	}
}

func TestPoolsEndpoint(t *testing.T) {
	h := newTestServer(t, nil,
		nil,
		nil,
		func() map[string]string {
			return map[string]string{"/dev/sda": "tank", "/dev/sdb": "artemis"}
		},
		nil,
	)

	req := httptest.NewRequest(http.MethodGet, "/pools", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rr.Code)
	}

	var pools map[string]string
	json.NewDecoder(rr.Body).Decode(&pools)
	if pools["/dev/sda"] != "tank" || pools["/dev/sdb"] != "artemis" {
		t.Errorf("unexpected pools: %+v", pools)
	}
}

func TestStateRejectsInvalidDevice(t *testing.T) {
	h := newTestServer(t, nil,
		func(device string) (string, error) { return "ACTIVE", nil },
		nil,
		nil,
		nil,
	)

	req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/state?device=%s", "../../etc/passwd"), nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("expected 400 for path traversal, got %d", rr.Code)
	}
}

func TestStateRejectsUnknownDevice(t *testing.T) {
	h := newTestServer(t, []string{"/dev/sda"}, // allowlist: only sda
		func(device string) (string, error) { return "ACTIVE", nil },
		nil,
		nil,
		nil,
	)

	req := httptest.NewRequest(http.MethodGet, "/state?device=/dev/sdb", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusForbidden {
		t.Errorf("expected 403 for unlisted device, got %d", rr.Code)
	}
}

func TestStateAllowsDeviceWhenNoAllowlist(t *testing.T) {
	h := newTestServer(t, nil, // no allowlist
		func(device string) (string, error) { return "ACTIVE", nil },
		nil,
		nil,
		nil,
	)

	req := httptest.NewRequest(http.MethodGet, "/state?device=/dev/sdc", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Errorf("expected 200 with no allowlist, got %d", rr.Code)
	}
}

func TestSleepEndpoint(t *testing.T) {
	called := ""
	h := newTestServer(t, nil,
		nil, nil, nil,
		func(device string) error { called = device; return nil },
	)

	req := httptest.NewRequest(http.MethodPost, "/sleep?device=/dev/sda", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rr.Code, rr.Body.String())
	}
	if called != "/dev/sda" {
		t.Errorf("expected standbyFn called with /dev/sda, got %q", called)
	}
}

func TestSleepRejectsInvalidDevice(t *testing.T) {
	h := newTestServer(t, nil,
		nil, nil, nil,
		func(device string) error { return nil },
	)

	req := httptest.NewRequest(http.MethodPost, "/sleep?device=../../etc/passwd", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusBadRequest {
		t.Errorf("expected 400 for path traversal, got %d", rr.Code)
	}
}

func TestSleepRejectsUnknownDevice(t *testing.T) {
	called := false
	h := newTestServer(t, []string{"/dev/sda"},
		nil, nil, nil,
		func(device string) error { called = true; return nil },
	)

	req := httptest.NewRequest(http.MethodPost, "/sleep?device=/dev/sdb", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusForbidden {
		t.Errorf("expected 403 for unlisted device, got %d", rr.Code)
	}
	if called {
		t.Error("standbyFn must not be called for a device not in the allowlist")
	}
}

func TestSleepStandbyError(t *testing.T) {
	h := newTestServer(t, nil,
		nil, nil, nil,
		func(device string) error { return fmt.Errorf("hdparm failed: exit status 1") },
	)

	req := httptest.NewRequest(http.MethodPost, "/sleep?device=/dev/sda", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusInternalServerError {
		t.Errorf("expected 500 when standbyFn returns error, got %d", rr.Code)
	}
	if body := rr.Body.String(); !strings.Contains(body, "hdparm failed") {
		t.Errorf("expected error text in body, got %q", body)
	}
}

func TestSleepNotImplemented(t *testing.T) {
	h := newTestServer(t, nil,
		nil, nil, nil,
		nil, // standbyFn absent
	)

	req := httptest.NewRequest(http.MethodPost, "/sleep?device=/dev/sda", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusNotImplemented {
		t.Errorf("expected 501 when standbyFn is nil, got %d", rr.Code)
	}
}

func TestHealthEndpoint(t *testing.T) {
	h := newTestServer(t, []string{"/dev/sda"},
		nil, nil, nil, nil,
	)

	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rr.Code)
	}

	var resp map[string]any
	json.NewDecoder(rr.Body).Decode(&resp)
	if resp["ok"] != true {
		t.Errorf("expected ok=true, got %v", resp["ok"])
	}
}
