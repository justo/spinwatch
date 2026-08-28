package attribution

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// ContainerInfo is what the runtime knows about a container beyond its id.
//
// Compose fills in Project and Service; a container started by plain
// `docker run` leaves them empty, which is why Name and Image are kept
// separately rather than being derived from them. On TrueNAS every app is a
// compose project — middleware runs `docker compose -p ix-<app_name>` — so
// Project is the app instance the user named in the UI and Service is the role
// within it (`server`, `postgres`, `machine-learning`).
type ContainerInfo struct {
	Name    string // Docker's container name, minus the leading "/"
	Image   string // image reference the container was created from
	Project string // com.docker.compose.project, "" outside compose
	Service string // com.docker.compose.service, "" outside compose
}

// Labels Compose stamps on every container it creates. Reading them is what
// makes "postgres, part of Immich" available without parsing it back out of a
// container name — service names contain hyphens (`machine-learning`), so
// splitting `ix-<project>-<service>-<n>` is ambiguous.
const (
	composeProjectLabel = "com.docker.compose.project"
	composeServiceLabel = "com.docker.compose.service"
)

// Resolver resolves Docker container IDs to their name, image and compose
// identity via the Docker Unix socket API. Results are cached; container IDs
// are unique and none of these change while a container is running.
type Resolver struct {
	client *http.Client
	cache  sync.Map // string(id) → ContainerInfo
	log    *slog.Logger
}

// NewResolver creates a Resolver that dials the Docker socket at socketPath.
func NewResolver(socketPath string, log *slog.Logger) *Resolver {
	return &Resolver{
		client: &http.Client{
			Transport: &http.Transport{
				DialContext: func(_ context.Context, _, _ string) (net.Conn, error) {
					return net.Dial("unix", socketPath)
				},
			},
			Timeout: 2 * time.Second,
		},
		log: log,
	}
}

// Resolve returns what is known about the container with the given id, or a
// zero ContainerInfo on failure or empty id.
func (r *Resolver) Resolve(id string) ContainerInfo {
	if id == "" {
		return ContainerInfo{}
	}
	if v, ok := r.cache.Load(id); ok {
		return v.(ContainerInfo)
	}
	info := r.fetch(id)
	// Cache failures (a zero info) too — prevents retry storms on a dead
	// container. The cache is never evicted; a probe restart is required to
	// re-resolve after a transient Docker API failure.
	r.cache.Store(id, info)
	return info
}

// fetch reads one container inspect response. Everything ContainerInfo carries
// comes out of this single request, so adding image and compose identity costs
// no extra round trip over resolving the name alone.
func (r *Resolver) fetch(id string) ContainerInfo {
	req, err := http.NewRequest(http.MethodGet, "http://docker/containers/"+id+"/json", nil)
	if err != nil {
		return ContainerInfo{}
	}
	resp, err := r.client.Do(req)
	if err != nil {
		r.log.Debug("docker container resolution failed", "container_id", id, "err", err)
		return ContainerInfo{}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		r.log.Debug("docker API returned non-200", "container_id", id, "status", resp.StatusCode)
		return ContainerInfo{}
	}
	var result struct {
		Name   string `json:"Name"`
		Config struct {
			Image  string            `json:"Image"`
			Labels map[string]string `json:"Labels"`
		} `json:"Config"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		r.log.Debug("docker API response unparseable", "container_id", id, "err", err)
		return ContainerInfo{}
	}
	return ContainerInfo{
		// Docker returns names with a leading "/" which is stripped.
		Name:    strings.TrimPrefix(result.Name, "/"),
		Image:   result.Config.Image,
		Project: result.Config.Labels[composeProjectLabel],
		Service: result.Config.Labels[composeServiceLabel],
	}
}

// DataRoot returns the Docker daemon's data-root — the directory holding image
// layers, container writable layers and per-container logs.
//
// It rides the socket this Resolver already dials, which is why it lives here
// rather than in a placement-specific client. Deliberately uncached: the
// caller (internal/placement) has its own TTL, and caching a failure the way
// Resolve does would strand the probe on "unknown" until restart for a daemon
// that was merely restarting.
func (r *Resolver) DataRoot() (string, error) {
	req, err := http.NewRequest(http.MethodGet, "http://docker/info", nil)
	if err != nil {
		return "", err
	}
	resp, err := r.client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("docker /info returned %d", resp.StatusCode)
	}
	var result struct {
		DockerRootDir string `json:"DockerRootDir"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", err
	}
	return result.DockerRootDir, nil
}
