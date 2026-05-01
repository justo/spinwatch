package server_test

import (
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/justo/spinwatch/smartctl-sidecar/internal/server"
	"github.com/justo/spinwatch/smartctl-sidecar/internal/smartctl"
)

func newTestServer(t *testing.T, devices []string, stateFn smartctl.StateFn, inventFn smartctl.InventoryFn, poolsFn func() map[string]string) http.Handler {
	t.Helper()
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
	srv := server.New(devices, stateFn, inventFn, poolsFn, log)
	return srv.Handler()
}

func TestStateEndpoint(t *testing.T) {
	h := newTestServer(t, nil,
		func(device string) (string, error) { return "STANDBY", nil },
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
	)

	req := httptest.NewRequest(http.MethodGet, "/state?device=/dev/sdc", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Errorf("expected 200 with no allowlist, got %d", rr.Code)
	}
}

func TestHealthEndpoint(t *testing.T) {
	h := newTestServer(t, []string{"/dev/sda"},
		nil, nil, nil,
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
