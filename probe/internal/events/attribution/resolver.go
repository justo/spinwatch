package attribution

import (
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Resolver resolves Docker container IDs to human-readable names via the Docker
// Unix socket API. Names are cached; container IDs are unique and names don't
// change while a container is running.
type Resolver struct {
	client *http.Client
	cache  sync.Map // string(id) → string(name)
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

// Resolve returns the container name for id, or "" on failure or empty id.
// Docker returns names with a leading "/" which is stripped.
func (r *Resolver) Resolve(id string) string {
	if id == "" {
		return ""
	}
	if v, ok := r.cache.Load(id); ok {
		return v.(string)
	}
	name := r.fetch(id)
	// Cache failures (empty name) too — prevents retry storms on a dead container.
	// The cache is never evicted; a probe restart is required to re-resolve after
	// a transient Docker API failure.
	r.cache.Store(id, name)
	return name
}

func (r *Resolver) fetch(id string) string {
	req, err := http.NewRequest(http.MethodGet, "http://docker/containers/"+id+"/json", nil)
	if err != nil {
		return ""
	}
	resp, err := r.client.Do(req)
	if err != nil {
		r.log.Debug("docker name resolution failed", "container_id", id, "err", err)
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		r.log.Debug("docker API returned non-200", "container_id", id, "status", resp.StatusCode)
		return ""
	}
	var result struct {
		Name string `json:"Name"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		r.log.Debug("docker API response unparseable", "container_id", id, "err", err)
		return ""
	}
	return strings.TrimPrefix(result.Name, "/")
}
