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

	// php-fpm is the process inside a Nextcloud container; container_name is resolved
	// from /proc/{pid}/cgroup by the docker attribution package.
	err := client.PostWake(ingest.WakePayload{
		Device:  "/dev/sdb",
		WokenAt: 1714000000,
		Attributions: []ingest.WakeAttribution{
			{
				ProcessName:   "php-fpm",
				ContainerName: "nextcloud",
				WriteCount:    3,
				FirstWriteAt:  1713999998,
				LastWriteAt:   1713999999,
				Confidence:    "high",
			},
		},
	})
	if err != nil {
		t.Fatalf("PostWake error: %v", err)
	}
	if len(got.Attributions) != 1 {
		t.Fatalf("expected 1 attribution, got %d", len(got.Attributions))
	}
	if got.Attributions[0].ProcessName != "php-fpm" || got.Attributions[0].ContainerName != "nextcloud" || got.Attributions[0].Confidence != "high" {
		t.Errorf("unexpected attribution: %+v", got.Attributions[0])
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

func TestPing(t *testing.T) {
	var got ingest.PingPayload
	srv, client := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ingest/ping" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		body, _ := io.ReadAll(r.Body)
		json.Unmarshal(body, &got)
		w.WriteHeader(http.StatusNoContent)
	})
	_ = srv

	err := client.Ping([]string{"/tank", "/artemis"})
	if err != nil {
		t.Fatalf("Ping error: %v", err)
	}
	if got.TS == 0 {
		t.Error("expected non-zero TS in ping payload")
	}
	if len(got.FatracePaths) != 2 {
		t.Errorf("expected 2 fatrace paths, got %v", got.FatracePaths)
	}
}

func TestGetConfig(t *testing.T) {
	srv, client := newTestServer(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ingest/config" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		json.NewEncoder(w).Encode(ingest.ConfigResponse{
			PollIntervalSeconds: 30,
			PingIntervalSeconds: 5,
			FatraceEnabled:      true,
			WatchedDevices:      []string{"/dev/sdb", "/dev/sdc"},
		})
	})
	_ = srv

	cfg, err := client.GetConfig()
	if err != nil {
		t.Fatalf("GetConfig error: %v", err)
	}
	if cfg.PollIntervalSeconds != 30 || cfg.PingIntervalSeconds != 5 || len(cfg.WatchedDevices) != 2 {
		t.Errorf("unexpected config: %+v", cfg)
	}
}
