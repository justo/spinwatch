// Package sidecar provides HTTP clients for the fatrace-sidecar and smartctl-sidecar.
// All communication uses HTTP over Unix domain sockets — no TCP, no network traffic.
package sidecar

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"time"
)

// unixTransport returns an http.Transport that dials the given Unix socket path.
func unixTransport(socketPath string) *http.Transport {
	return &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
		},
	}
}

// unixClient returns an *http.Client backed by a Unix socket transport.
func unixClient(socketPath string, timeout time.Duration) *http.Client {
	return &http.Client{
		Transport: unixTransport(socketPath),
		Timeout:   timeout,
	}
}

// ------------------------------------------------------------------
// FatraceClient
// ------------------------------------------------------------------

// Event mirrors the fatrace-sidecar's Event type.
type Event struct {
	Process       string    `json:"process"`
	PID           int       `json:"pid"`
	ContainerID   string    `json:"container_id,omitempty"`
	ContainerName string    `json:"container_name,omitempty"`
	Path          string    `json:"path"`
	At            time.Time `json:"at"`
}

// queryRequest mirrors the fatrace-sidecar's QueryRequest.
type queryRequest struct {
	WokenAt       int64    `json:"woken_at"`
	WindowSeconds int      `json:"window_seconds"`
	Paths         []string `json:"paths"`
}

// FatraceClient queries the fatrace-sidecar via Unix socket.
type FatraceClient struct {
	socketPath string
	http       *http.Client
}

// NewFatraceClient creates a client for the fatrace-sidecar at socketPath.
func NewFatraceClient(socketPath string) *FatraceClient {
	return &FatraceClient{
		socketPath: socketPath,
		http:       unixClient(socketPath, 5*time.Second),
	}
}

// FatraceHealth mirrors the fatrace-sidecar's /health response.
type FatraceHealth struct {
	OK         bool     `json:"ok"`
	BufferSize int      `json:"buffer_size"`
	WatchPaths []string `json:"watch_paths"`
}

// Health calls GET /health on the fatrace-sidecar and returns its watch paths.
// Returns (nil, nil) if the socket is unavailable.
func (c *FatraceClient) Health(ctx context.Context) (*FatraceHealth, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/health", nil)
	if err != nil {
		return nil, err
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, nil
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fatrace-sidecar health: status %d", resp.StatusCode)
	}
	var h FatraceHealth
	if err := json.NewDecoder(resp.Body).Decode(&h); err != nil {
		return nil, fmt.Errorf("fatrace-sidecar health: decode: %w", err)
	}
	return &h, nil
}

// Query returns events around the given wake time.
// Returns (nil, nil) if the socket is unavailable — attribution is best-effort.
func (c *FatraceClient) Query(ctx context.Context, wokenAt time.Time, windowSeconds int, paths []string) ([]Event, error) {
	body, err := json.Marshal(queryRequest{
		WokenAt:       wokenAt.Unix(),
		WindowSeconds: windowSeconds,
		Paths:         paths,
	})
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://unix/query", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		// Socket unavailable — attribution is best-effort, log caller-side and continue.
		return nil, nil
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("fatrace-sidecar query: status %d", resp.StatusCode)
	}

	var events []Event
	if err := json.NewDecoder(resp.Body).Decode(&events); err != nil {
		return nil, fmt.Errorf("fatrace-sidecar query: decode: %w", err)
	}
	return events, nil
}

// ------------------------------------------------------------------
// SmartctlClient
// ------------------------------------------------------------------

// DiskInfo mirrors the smartctl-sidecar's DiskInfo type.
type DiskInfo struct {
	Device string `json:"device"`
	Model  string `json:"model"`
	Serial string `json:"serial"`
}

// SmartctlClient queries the smartctl-sidecar via Unix socket.
type SmartctlClient struct {
	socketPath string
	http       *http.Client
}

// NewSmartctlClient creates a client for the smartctl-sidecar at socketPath.
func NewSmartctlClient(socketPath string) *SmartctlClient {
	return &SmartctlClient{
		socketPath: socketPath,
		http:       unixClient(socketPath, 10*time.Second),
	}
}

// State queries a device's current power state.
func (c *SmartctlClient) State(ctx context.Context, device string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		"http://unix/state?device="+url.QueryEscape(device), nil)
	if err != nil {
		return "", err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return "", fmt.Errorf("smartctl-sidecar state: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("smartctl-sidecar state: status %d", resp.StatusCode)
	}

	var result struct {
		RawState string `json:"raw_state"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return "", fmt.Errorf("smartctl-sidecar state: decode: %w", err)
	}
	return result.RawState, nil
}

// Inventory queries a device's model and serial number.
func (c *SmartctlClient) Inventory(ctx context.Context, device string) (DiskInfo, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		"http://unix/inventory?device="+url.QueryEscape(device), nil)
	if err != nil {
		return DiskInfo{}, err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return DiskInfo{}, fmt.Errorf("smartctl-sidecar inventory: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return DiskInfo{}, fmt.Errorf("smartctl-sidecar inventory: status %d", resp.StatusCode)
	}

	var info DiskInfo
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil {
		return DiskInfo{}, fmt.Errorf("smartctl-sidecar inventory: decode: %w", err)
	}
	return info, nil
}

// Pools returns the device→pool map from blkid.
func (c *SmartctlClient) Pools(ctx context.Context) (map[string]string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://unix/pools", nil)
	if err != nil {
		return nil, err
	}

	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("smartctl-sidecar pools: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("smartctl-sidecar pools: status %d", resp.StatusCode)
	}

	var pools map[string]string
	if err := json.NewDecoder(resp.Body).Decode(&pools); err != nil {
		return nil, fmt.Errorf("smartctl-sidecar pools: decode: %w", err)
	}
	return pools, nil
}

// SmartctlFn returns a poller-compatible function that calls State on this client.
// Uses a 5-second timeout per call.
func (c *SmartctlClient) SmartctlFn() func(string) (string, error) {
	return func(device string) (string, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return c.State(ctx, device)
	}
}
