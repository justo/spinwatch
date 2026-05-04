package docker

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Resolver resolves Docker container IDs to human-readable names via the Docker
// Unix socket API. Names are cached for the lifetime of the resolver; container
// IDs are unique and names don't change while a container is running.
type Resolver struct {
	client *http.Client
	cache  sync.Map // string(id) → string(name)
}

// NewResolver creates a Resolver that dials the Docker socket at socketPath.
func NewResolver(socketPath string) *Resolver {
	return &Resolver{
		client: &http.Client{
			Transport: &http.Transport{
				DialContext: func(_ context.Context, _, _ string) (net.Conn, error) {
					return net.Dial("unix", socketPath)
				},
			},
			Timeout: 2 * time.Second,
		},
	}
}

// Resolve returns the container name for id, or "" on failure or empty id.
// Docker returns names with a leading "/" (e.g. "/myapp") which is stripped.
func (r *Resolver) Resolve(id string) string {
	if id == "" {
		return ""
	}
	if v, ok := r.cache.Load(id); ok {
		return v.(string)
	}
	name := r.fetch(id)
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
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return ""
	}
	var result struct {
		Name string `json:"Name"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return ""
	}
	return strings.TrimPrefix(result.Name, "/")
}
