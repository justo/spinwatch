package ingest_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/justo/spinwatch/internal/ingest"
)

func newTestServer(t *testing.T, handler http.HandlerFunc) (*httptest.Server, *ingest.Client) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return srv, ingest.New(srv.URL, "test-secret")
}

func TestPostState(t *testing.T) {
	var got ingest.StatePayload
	srv, client := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ingest/state" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer test-secret" {
			t.Error("missing auth header")
		}
		body, _ := io.ReadAll(r.Body)
		json.Unmarshal(body, &got)
		w.WriteHeader(http.StatusNoContent)
	})
	_ = srv

	err := client.PostState(ingest.StatePayload{Device: "/dev/sdb", RawState: "STANDBY_Z", TS: 1714000000})
	if err != nil {
		t.Fatalf("PostState error: %v", err)
	}
	if got.Device != "/dev/sdb" || got.RawState != "STANDBY_Z" {
		t.Errorf("unexpected payload: %+v", got)
	}
}

func TestPostWake(t *testing.T) {
	var got ingest.WakePayload
	srv, client := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		json.Unmarshal(body, &got)
		w.WriteHeader(http.StatusNoContent)
	})
	_ = srv

	err := client.PostWake(ingest.WakePayload{
		Device: "/dev/sdb", WokenAt: 1714000000,
		WakerProcess: "plex", AttributionConfidence: "high",
	})
	if err != nil {
		t.Fatalf("PostWake error: %v", err)
	}
	if got.WakerProcess != "plex" || got.AttributionConfidence != "high" {
		t.Errorf("unexpected payload: %+v", got)
	}
}

func TestPostReturnsErrorOnNon2xx(t *testing.T) {
	srv, client := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	})
	_ = srv

	err := client.PostState(ingest.StatePayload{Device: "/dev/sdb", RawState: "ACTIVE", TS: 1714000000})
	if err == nil {
		t.Error("expected error on 500, got nil")
	}
}

func TestGetConfig(t *testing.T) {
	srv, client := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ingest/config" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		json.NewEncoder(w).Encode(ingest.ConfigResponse{
			PollIntervalSeconds: 30,
			FatraceEnabled:      true,
			WatchedDevices:      []string{"/dev/sdb", "/dev/sdc"},
		})
	})
	_ = srv

	cfg, err := client.GetConfig()
	if err != nil {
		t.Fatalf("GetConfig error: %v", err)
	}
	if cfg.PollIntervalSeconds != 30 || len(cfg.WatchedDevices) != 2 {
		t.Errorf("unexpected config: %+v", cfg)
	}
}
