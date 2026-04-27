// Package ingest sends sensor data to the web server's /ingest endpoints.
package ingest

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"time"
)

type Client struct {
	base   string
	secret string
	http   *http.Client
}

func New(baseURL, secret string) *Client {
	return &Client{
		base:   baseURL,
		secret: secret,
		http:   &http.Client{Timeout: 10 * time.Second},
	}
}

type DiskRecord struct {
	Device string `json:"device"`
	Label  string `json:"label,omitempty"`
	Pool   string `json:"pool,omitempty"`
	Model  string `json:"model,omitempty"`
	Serial string `json:"serial,omitempty"`
}

// StatePayload reports a power state change. RawState is the raw string from
// smartctl, e.g. "IDLE_B" or "STANDBY_Z". Tier resolution happens server-side.
type StatePayload struct {
	Device   string `json:"device"`
	RawState string `json:"raw_state"`
	TS       int64  `json:"ts"`
}

type WakePayload struct {
	Device                string `json:"device"`
	WokenAt               int64  `json:"woken_at"`
	WakerPID              int    `json:"waker_pid,omitempty"`
	WakerProcess          string `json:"waker_process,omitempty"`
	WakerPath             string `json:"waker_path,omitempty"`
	ContainerID           string `json:"container_id,omitempty"`
	ContainerName         string `json:"container_name,omitempty"`
	AttributionConfidence string `json:"attribution_confidence"`
}

type LoadCyclePayload struct {
	Device string `json:"device"`
	Count  int    `json:"count"`
	TS     int64  `json:"ts"`
}

type ConfigResponse struct {
	PollIntervalSeconds      int      `json:"poll_interval_seconds"`
	FatraceEnabled           bool     `json:"fatrace_enabled"`
	RetentionDays            int      `json:"retention_days"`
	AttributionWindowSeconds int      `json:"attribution_window_seconds"`
	WatchedDevices           []string `json:"watched_devices"`
}

func (c *Client) PostDisks(disks []DiskRecord) error {
	return c.post("/ingest/disks", map[string]any{"disks": disks})
}

func (c *Client) PostState(p StatePayload) error {
	return c.post("/ingest/state", p)
}

func (c *Client) PostWake(p WakePayload) error {
	return c.post("/ingest/wake", p)
}

func (c *Client) PostLoadCycle(p LoadCyclePayload) error {
	return c.post("/ingest/load-cycle", p)
}

func (c *Client) GetConfig() (*ConfigResponse, error) {
	req, err := http.NewRequest(http.MethodGet, c.base+"/ingest/config", nil)
	if err != nil {
		return nil, err
	}
	c.auth(req)
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("ingest/config: status %d", resp.StatusCode)
	}
	var cfg ConfigResponse
	return &cfg, json.NewDecoder(resp.Body).Decode(&cfg)
}

func (c *Client) post(path string, body any) error {
	b, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequest(http.MethodPost, c.base+path, bytes.NewReader(b))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	c.auth(req)
	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%s: status %d", path, resp.StatusCode)
	}
	return nil
}

func (c *Client) auth(req *http.Request) {
	if c.secret != "" {
		req.Header.Set("Authorization", "Bearer "+c.secret)
	}
}
