package attribution_test

import (
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/justo/spinwatch/probe/internal/events/attribution"
)

// startFakeDocker starts an HTTP server on a temp Unix socket. The caller's
// handler receives the Docker-style container inspect requests.
// The socket path is returned so callers can build a Resolver from it.
func startFakeDocker(t *testing.T, handler http.Handler) string {
	t.Helper()
	// Use /tmp to keep path short (macOS temp dirs can exceed socket path limits).
	dir, err := os.MkdirTemp("/tmp", "dockertest-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })

	socketPath := filepath.Join(dir, "docker.sock")
	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		t.Fatalf("net.Listen unix %s: %v", socketPath, err)
	}
	srv := &http.Server{Handler: handler}
	go srv.Serve(ln) //nolint:errcheck
	t.Cleanup(func() { srv.Close() })
	return socketPath
}

func dockerHandler(statusCode int, name string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(statusCode)
		if name != "" {
			json.NewEncoder(w).Encode(map[string]string{"Name": name}) //nolint:errcheck
		}
	}
}

// --- Resolver.Resolve ---

func TestResolver_EmptyID_ReturnsEmpty(t *testing.T) {
	sock := startFakeDocker(t, http.NotFoundHandler())
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if got := r.Resolve(""); got != "" {
		t.Errorf("empty id: got %q, want empty", got)
	}
}

func TestResolver_DockerSuccess_ReturnsName(t *testing.T) {
	sock := startFakeDocker(t, dockerHandler(http.StatusOK, "/my-container"))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != "my-container" {
		t.Errorf("Resolve: got %q, want my-container", got)
	}
}

func TestResolver_DockerName_LeadingSlashStripped(t *testing.T) {
	// Docker API returns names with a leading "/" which must be stripped.
	sock := startFakeDocker(t, dockerHandler(http.StatusOK, "/some-container"))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != "some-container" {
		t.Errorf("leading slash not stripped: got %q", got)
	}
}

func TestResolver_DockerName_NoLeadingSlash(t *testing.T) {
	// If Docker returns a name without leading slash, it should pass through unchanged.
	sock := startFakeDocker(t, dockerHandler(http.StatusOK, "bare-name"))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != "bare-name" {
		t.Errorf("name without slash: got %q, want bare-name", got)
	}
}

func TestResolver_DockerNotFound_ReturnsEmpty(t *testing.T) {
	sock := startFakeDocker(t, dockerHandler(http.StatusNotFound, ""))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("nosuchcontainer123")
	if got != "" {
		t.Errorf("404 response: got %q, want empty", got)
	}
}

func TestResolver_DockerServerError_ReturnsEmpty(t *testing.T) {
	sock := startFakeDocker(t, dockerHandler(http.StatusInternalServerError, ""))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != "" {
		t.Errorf("500 response: got %q, want empty", got)
	}
}

func TestResolver_DockerInvalidJSON_ReturnsEmpty(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte("not-json{{{{")) //nolint:errcheck
	})
	sock := startFakeDocker(t, handler)
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != "" {
		t.Errorf("invalid JSON: got %q, want empty", got)
	}
}

func TestResolver_DockerEmptyBody_ReturnsEmpty(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		// Empty body — JSON decode of Name produces "".
	})
	sock := startFakeDocker(t, handler)
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != "" {
		t.Errorf("empty body: got %q, want empty", got)
	}
}

func TestResolver_SocketUnreachable_ReturnsEmpty(t *testing.T) {
	// Point resolver at a socket path that doesn't exist.
	r := attribution.NewResolver("/tmp/does-not-exist-at-all.sock", slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != "" {
		t.Errorf("unreachable socket: got %q, want empty", got)
	}
}

func TestResolver_Cache_SecondCallNotFetched(t *testing.T) {
	fetchCount := 0
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetchCount++
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]string{"Name": "/cached-name"}) //nolint:errcheck
	})
	sock := startFakeDocker(t, handler)
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))

	first := r.Resolve("abc123def456")
	second := r.Resolve("abc123def456")

	if fetchCount != 1 {
		t.Errorf("expected exactly 1 Docker fetch, got %d", fetchCount)
	}
	if first != second || first != "cached-name" {
		t.Errorf("cache inconsistency: first=%q second=%q", first, second)
	}
}

func TestResolver_Cache_DifferentIDsIndependent(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// URL is /containers/<id>/json — extract the second path segment.
		parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 3)
		id := ""
		if len(parts) >= 2 {
			id = parts[1]
		}
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]string{"Name": "/" + id}) //nolint:errcheck
	})
	sock := startFakeDocker(t, handler)
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))

	n1 := r.Resolve("aaaaaaaaaaaa")
	n2 := r.Resolve("bbbbbbbbbbbb")

	if n1 != "aaaaaaaaaaaa" {
		t.Errorf("first ID: got %q, want aaaaaaaaaaaa", n1)
	}
	if n2 != "bbbbbbbbbbbb" {
		t.Errorf("second ID: got %q, want bbbbbbbbbbbb", n2)
	}
}

func TestResolver_Cache_FailureCached(t *testing.T) {
	// A failure (404) is also cached — the resolver should not retry.
	fetchCount := 0
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetchCount++
		w.WriteHeader(http.StatusNotFound)
	})
	sock := startFakeDocker(t, handler)
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))

	r.Resolve("abc123def456")
	r.Resolve("abc123def456")

	if fetchCount != 1 {
		t.Errorf("failed lookup should be cached: got %d fetches, want 1", fetchCount)
	}
}
