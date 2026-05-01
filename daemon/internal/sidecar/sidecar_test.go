package sidecar_test

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/justo/spinwatch/internal/sidecar"
)

// startUnixServer starts an httptest server on a temp Unix socket and returns
// the socket path. The socket is cleaned up when the test ends.
//
// Note: Unix socket paths have a kernel limit of ~104 chars on macOS.
// We use os.MkdirTemp with a short prefix to stay within that limit.
func startUnixServer(t *testing.T, handler http.Handler) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "sw")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sockPath := filepath.Join(dir, "t.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	srv := httptest.NewUnstartedServer(handler)
	srv.Listener = ln
	srv.Start()
	t.Cleanup(srv.Close)
	return sockPath
}

func TestFatraceClientQuery(t *testing.T) {
	now := time.Now().Truncate(time.Second)

	// Fake fatrace-sidecar that echoes back a canned event list.
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/query" || r.Method != http.MethodPost {
			http.Error(w, "unexpected", http.StatusBadRequest)
			return
		}
		var req struct {
			WokenAt       int64    `json:"woken_at"`
			WindowSeconds int      `json:"window_seconds"`
			Paths         []string `json:"paths"`
		}
		json.NewDecoder(r.Body).Decode(&req)
		if req.WindowSeconds != 30 {
			http.Error(w, "wrong window", http.StatusBadRequest)
			return
		}
		events := []sidecar.Event{
			{Process: "rsync", PID: 42, Path: "/mnt/tank/backup.tar", At: now},
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(events)
	})

	sockPath := startUnixServer(t, handler)
	client := sidecar.NewFatraceClient(sockPath)

	events, err := client.Query(context.Background(), now, 30, []string{"/mnt/tank"})
	if err != nil {
		t.Fatalf("Query error: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("expected 1 event, got %d", len(events))
	}
	if events[0].Process != "rsync" || events[0].PID != 42 {
		t.Errorf("unexpected event: %+v", events[0])
	}
}

func TestSmartctlClientState(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/state" {
			http.Error(w, "unexpected", http.StatusBadRequest)
			return
		}
		if r.URL.Query().Get("device") != "/dev/sda" {
			http.Error(w, "unexpected device", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"raw_state": "STANDBY"})
	})

	sockPath := startUnixServer(t, handler)
	client := sidecar.NewSmartctlClient(sockPath)

	state, err := client.State(context.Background(), "/dev/sda")
	if err != nil {
		t.Fatalf("State error: %v", err)
	}
	if state != "STANDBY" {
		t.Errorf("expected STANDBY, got %q", state)
	}
}

func TestSmartctlClientPools(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/pools" {
			http.Error(w, "unexpected", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{
			"/dev/sda": "tank",
			"/dev/sdb": "artemis",
		})
	})

	sockPath := startUnixServer(t, handler)
	client := sidecar.NewSmartctlClient(sockPath)

	pools, err := client.Pools(context.Background())
	if err != nil {
		t.Fatalf("Pools error: %v", err)
	}
	if pools["/dev/sda"] != "tank" || pools["/dev/sdb"] != "artemis" {
		t.Errorf("unexpected pools: %+v", pools)
	}
}

func TestSmartctlClientReturnsErrorOn4xx(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "forbidden", http.StatusForbidden)
	})

	sockPath := startUnixServer(t, handler)
	client := sidecar.NewSmartctlClient(sockPath)

	_, err := client.State(context.Background(), "/dev/sdb")
	if err == nil {
		t.Error("expected error on 403, got nil")
	}
}
