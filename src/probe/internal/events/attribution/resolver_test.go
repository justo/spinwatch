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

	"github.com/justo/spinwatch/src/probe/internal/events/attribution"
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
			json.NewEncoder(w).Encode(map[string]any{"Name": name}) //nolint:errcheck
		}
	}
}

// inspectHandler answers with a full container inspect body: name, image and
// the labels Compose stamps on everything it creates.
func inspectHandler(name, image string, labels map[string]string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]any{ //nolint:errcheck
			"Name":   name,
			"Config": map[string]any{"Image": image, "Labels": labels},
		})
	}
}

// --- Resolver.Resolve ---

func TestResolver_EmptyID_ReturnsEmpty(t *testing.T) {
	sock := startFakeDocker(t, http.NotFoundHandler())
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if got := r.Resolve(""); got != (attribution.ContainerInfo{}) {
		t.Errorf("empty id: got %+v, want zero", got)
	}
}

func TestResolver_DockerSuccess_ReturnsName(t *testing.T) {
	sock := startFakeDocker(t, dockerHandler(http.StatusOK, "/my-container"))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got.Name != "my-container" {
		t.Errorf("Resolve: got %q, want my-container", got.Name)
	}
}

func TestResolver_DockerName_LeadingSlashStripped(t *testing.T) {
	// Docker API returns names with a leading "/" which must be stripped.
	sock := startFakeDocker(t, dockerHandler(http.StatusOK, "/some-container"))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got.Name != "some-container" {
		t.Errorf("leading slash not stripped: got %q", got.Name)
	}
}

func TestResolver_DockerName_NoLeadingSlash(t *testing.T) {
	// If Docker returns a name without leading slash, it should pass through unchanged.
	sock := startFakeDocker(t, dockerHandler(http.StatusOK, "bare-name"))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got.Name != "bare-name" {
		t.Errorf("name without slash: got %q, want bare-name", got.Name)
	}
}

func TestResolver_DockerNotFound_ReturnsEmpty(t *testing.T) {
	sock := startFakeDocker(t, dockerHandler(http.StatusNotFound, ""))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("nosuchcontainer123")
	if got != (attribution.ContainerInfo{}) {
		t.Errorf("404 response: got %+v, want zero", got)
	}
}

func TestResolver_DockerServerError_ReturnsEmpty(t *testing.T) {
	sock := startFakeDocker(t, dockerHandler(http.StatusInternalServerError, ""))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != (attribution.ContainerInfo{}) {
		t.Errorf("500 response: got %+v, want zero", got)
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
	if got != (attribution.ContainerInfo{}) {
		t.Errorf("invalid JSON: got %+v, want zero", got)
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
	if got != (attribution.ContainerInfo{}) {
		t.Errorf("empty body: got %+v, want zero", got)
	}
}

func TestResolver_SocketUnreachable_ReturnsEmpty(t *testing.T) {
	// Point resolver at a socket path that doesn't exist.
	r := attribution.NewResolver("/tmp/does-not-exist-at-all.sock", slog.New(slog.NewTextHandler(io.Discard, nil)))
	got := r.Resolve("abc123def456")
	if got != (attribution.ContainerInfo{}) {
		t.Errorf("unreachable socket: got %+v, want zero", got)
	}
}

func TestResolver_Cache_SecondCallNotFetched(t *testing.T) {
	fetchCount := 0
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fetchCount++
		w.WriteHeader(http.StatusOK)
		json.NewEncoder(w).Encode(map[string]any{"Name": "/cached-name"}) //nolint:errcheck
	})
	sock := startFakeDocker(t, handler)
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))

	first := r.Resolve("abc123def456")
	second := r.Resolve("abc123def456")

	if fetchCount != 1 {
		t.Errorf("expected exactly 1 Docker fetch, got %d", fetchCount)
	}
	if first != second || first.Name != "cached-name" {
		t.Errorf("cache inconsistency: first=%+v second=%+v", first, second)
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
		json.NewEncoder(w).Encode(map[string]any{"Name": "/" + id}) //nolint:errcheck
	})
	sock := startFakeDocker(t, handler)
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))

	n1 := r.Resolve("aaaaaaaaaaaa")
	n2 := r.Resolve("bbbbbbbbbbbb")

	if n1.Name != "aaaaaaaaaaaa" {
		t.Errorf("first ID: got %q, want aaaaaaaaaaaa", n1.Name)
	}
	if n2.Name != "bbbbbbbbbbbb" {
		t.Errorf("second ID: got %q, want bbbbbbbbbbbb", n2.Name)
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

// --- image and compose identity (#172) ---

func TestResolver_CapturesImageAndComposeIdentity(t *testing.T) {
	// A TrueNAS app container: middleware runs `docker compose -p ix-<app_name>`,
	// so the project label carries the app instance and the service label the
	// role within it.
	sock := startFakeDocker(t, inspectHandler(
		"/ix-immich-pgvecto-1",
		"ghcr.io/immich-app/postgres:18-vectorchord0.5.3",
		map[string]string{
			"com.docker.compose.project": "ix-immich",
			"com.docker.compose.service": "pgvecto",
			"com.docker.compose.version": "2.39.1",
		},
	))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))

	got := r.Resolve("abc123def456")
	want := attribution.ContainerInfo{
		Name:    "ix-immich-pgvecto-1",
		Image:   "ghcr.io/immich-app/postgres:18-vectorchord0.5.3",
		Project: "ix-immich",
		Service: "pgvecto",
	}
	if got != want {
		t.Errorf("Resolve: got %+v, want %+v", got, want)
	}
}

func TestResolver_NonComposeContainer_LeavesComposeFieldsEmpty(t *testing.T) {
	// `docker run` sets no compose labels. Name and image must still resolve —
	// that is why they are separate fields rather than derived from the project.
	sock := startFakeDocker(t, inspectHandler("/hand-rolled", "alpine:3.22", nil))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))

	got := r.Resolve("abc123def456")
	if got.Name != "hand-rolled" || got.Image != "alpine:3.22" {
		t.Errorf("name/image: got %+v", got)
	}
	if got.Project != "" || got.Service != "" {
		t.Errorf("compose fields should be empty outside compose: got %+v", got)
	}
}

func TestResolver_MissingConfig_ReturnsNameOnly(t *testing.T) {
	// An inspect body without Config must not fail the whole resolution.
	sock := startFakeDocker(t, dockerHandler(http.StatusOK, "/legacy"))
	r := attribution.NewResolver(sock, slog.New(slog.NewTextHandler(io.Discard, nil)))

	got := r.Resolve("abc123def456")
	if got.Name != "legacy" || got.Image != "" || got.Project != "" || got.Service != "" {
		t.Errorf("missing Config: got %+v, want name only", got)
	}
}

func TestResolver_DataRoot(t *testing.T) {
	socket := startFakeDocker(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/info" {
			t.Errorf("DataRoot requested %s, want /info", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"DockerRootDir": "/mnt/.ix-apps/docker"}) //nolint:errcheck
	}))

	root, err := attribution.NewResolver(socket, slog.New(slog.NewTextHandler(io.Discard, nil))).DataRoot()
	if err != nil {
		t.Fatalf("DataRoot: %v", err)
	}
	if root != "/mnt/.ix-apps/docker" {
		t.Errorf("DataRoot = %q, want /mnt/.ix-apps/docker", root)
	}
}

func TestResolver_DataRoot_NonOK(t *testing.T) {
	socket := startFakeDocker(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	if _, err := attribution.NewResolver(socket, slog.New(slog.NewTextHandler(io.Discard, nil))).DataRoot(); err == nil {
		t.Error("DataRoot on a 500 returned no error")
	}
}

func TestResolver_DataRoot_SocketUnavailable(t *testing.T) {
	if _, err := attribution.NewResolver("/nonexistent/docker.sock", slog.New(slog.NewTextHandler(io.Discard, nil))).DataRoot(); err == nil {
		t.Error("DataRoot with no socket returned no error")
	}
}
