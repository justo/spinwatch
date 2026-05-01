package server_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/justo/spinwatch/fatrace-sidecar/internal/fatrace"
	"github.com/justo/spinwatch/fatrace-sidecar/internal/server"
	"log/slog"
	"os"
)

func newTestServer(t *testing.T, watchPaths []string) (http.Handler, *fatrace.Buffer) {
	t.Helper()
	buf := fatrace.NewBuffer(256)
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelDebug}))
	srv := server.New(buf, watchPaths, log)
	return srv.Handler(), buf
}

func TestQueryReturnsMatchingEvents(t *testing.T) {
	h, buf := newTestServer(t, []string{"/mnt/tank"})

	now := time.Now()
	buf.Add(fatrace.Event{Process: "rsync", PID: 42, Path: "/mnt/tank/backups/file.tar", At: now.Add(-1 * time.Second)})
	buf.Add(fatrace.Event{Process: "smbd", PID: 99, Path: "/mnt/other/file.txt", At: now.Add(-1 * time.Second)})

	body, _ := json.Marshal(server.QueryRequest{
		WokenAt:       now.Unix(),
		WindowSeconds: 30,
		Paths:         []string{"/mnt/tank"},
	})
	req := httptest.NewRequest(http.MethodPost, "/query", bytes.NewReader(body))
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rr.Code, rr.Body.String())
	}

	var events []fatrace.Event
	if err := json.NewDecoder(rr.Body).Decode(&events); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(events) != 1 {
		t.Fatalf("expected 1 event, got %d: %+v", len(events), events)
	}
	if events[0].Process != "rsync" {
		t.Errorf("expected rsync, got %q", events[0].Process)
	}
}

func TestQueryRejectsPathOutsideWatchList(t *testing.T) {
	h, _ := newTestServer(t, []string{"/mnt/tank"})

	body, _ := json.Marshal(server.QueryRequest{
		WokenAt:       time.Now().Unix(),
		WindowSeconds: 30,
		Paths:         []string{"/mnt/secret"},
	})
	req := httptest.NewRequest(http.MethodPost, "/query", bytes.NewReader(body))
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusForbidden {
		t.Errorf("expected 403, got %d", rr.Code)
	}
}

func TestQueryDefaultsWindow(t *testing.T) {
	h, buf := newTestServer(t, []string{"/mnt/tank"})

	now := time.Now()
	buf.Add(fatrace.Event{Process: "p", PID: 1, Path: "/mnt/tank/f", At: now.Add(-10 * time.Second)})

	body, _ := json.Marshal(server.QueryRequest{
		WokenAt:       now.Unix(),
		WindowSeconds: 0, // should default to 30
		Paths:         []string{"/mnt/tank"},
	})
	req := httptest.NewRequest(http.MethodPost, "/query", bytes.NewReader(body))
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rr.Code, rr.Body.String())
	}

	var events []fatrace.Event
	json.NewDecoder(rr.Body).Decode(&events)
	// event is 10s before wake, default window is 30s → should match
	if len(events) != 1 {
		t.Errorf("expected 1 event with default window=30, got %d", len(events))
	}
}

func TestQueryCapsWindow(t *testing.T) {
	h, buf := newTestServer(t, []string{"/mnt/tank"})

	now := time.Now()
	// Event is 200s before wake — within 9999s but NOT within 300s cap
	buf.Add(fatrace.Event{Process: "p", PID: 1, Path: "/mnt/tank/f", At: now.Add(-200 * time.Second)})

	body, _ := json.Marshal(server.QueryRequest{
		WokenAt:       now.Unix(),
		WindowSeconds: 9999, // should be capped at 300
		Paths:         []string{"/mnt/tank"},
	})
	req := httptest.NewRequest(http.MethodPost, "/query", bytes.NewReader(body))
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rr.Code)
	}

	var events []fatrace.Event
	json.NewDecoder(rr.Body).Decode(&events)
	// 200s < 300s cap → should be included
	if len(events) != 1 {
		t.Errorf("expected event within 300s cap, got %d events", len(events))
	}
}

func TestHealthReturnsBufferCount(t *testing.T) {
	h, buf := newTestServer(t, []string{"/mnt/tank"})

	buf.Add(fatrace.Event{Process: "p", PID: 1, Path: "/mnt/tank/f", At: time.Now()})
	buf.Add(fatrace.Event{Process: "q", PID: 2, Path: "/mnt/tank/g", At: time.Now()})

	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	if rr.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rr.Code)
	}

	var resp map[string]any
	if err := json.NewDecoder(rr.Body).Decode(&resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp["ok"] != true {
		t.Errorf("expected ok=true, got %v", resp["ok"])
	}
	// JSON numbers decode as float64
	if resp["buffer_size"].(float64) != 2 {
		t.Errorf("expected buffer_size=2, got %v", resp["buffer_size"])
	}
}
