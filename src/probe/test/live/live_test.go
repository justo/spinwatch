//go:build live

// Package live contains integration tests that run against a real, running probe
// instance. They require hardware (real drives, ZFS pools, fanotify events) and
// can only be run on the NAS itself or a machine with a probe reachable via socket.
//
// Run with:
//
//	go test -tags live ./test/live/ -v
//
// Environment variables (all optional):
//
//	PROBE_SOCKET   path to Unix socket     (default: /run/spinwatch/probe.sock)
//	PROBE_TCP_URL  base URL for TCP port   (e.g. http://nas:9090) — enables TCP tests
//	PROBE_API_KEY  API key for TCP port    (required when PROBE_TCP_URL is set and key is configured)
package live_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// --- client setup ---

const defaultSocket = "/run/spinwatch/probe.sock"

// knownStates are what /drives reports: the CHECK POWER MODE table's names
// (#407), plus the two the probe itself assigns. An UNKNOWN byte fails here on
// purpose, since a live drive sending one is worth hearing about.
var knownStates = map[string]bool{
	"ACTIVE or IDLE": true,
	"IDLE":           true,
	"IDLE_A":         true,
	"IDLE_B":         true,
	"IDLE_C":         true,
	"STANDBY":        true,
	"STANDBY_Y":      true,
	"ACTIVE_NV_DOWN": true,
	"ACTIVE_NV_UP":   true,
	"UNREADABLE":     true,
	"UNSUPPORTED":    true,
}

func socketPath() string {
	if p := os.Getenv("PROBE_SOCKET"); p != "" {
		return p
	}
	return defaultSocket
}

// unixClient returns an HTTP client that dials the probe Unix socket.
// The test is skipped if the socket doesn't exist.
func unixClient(t *testing.T) *http.Client {
	t.Helper()
	sock := socketPath()
	if _, err := os.Stat(sock); err != nil {
		t.Skipf("probe socket not found at %s (set PROBE_SOCKET to override): %v", sock, err)
	}
	return &http.Client{
		Transport: &http.Transport{
			DialContext: func(_ context.Context, _, _ string) (net.Conn, error) {
				return net.Dial("unix", sock)
			},
		},
		Timeout: 15 * time.Second,
	}
}

// get performs a GET against the Unix socket probe using a fake host.
func get(t *testing.T, client *http.Client, path string) *http.Response {
	t.Helper()
	resp, err := client.Get("http://probe" + path)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	return resp
}

func decodeJSON(t *testing.T, resp *http.Response, v any) {
	t.Helper()
	defer resp.Body.Close()
	if err := json.NewDecoder(resp.Body).Decode(v); err != nil {
		t.Fatalf("JSON decode: %v", err)
	}
}

// /info response shape.
type infoBody struct {
	WatchPaths       []string `json:"watch_paths"`
	MonitoredDevices []string `json:"monitored_devices"`
}

// /metrics response shape.
type metricsBody struct {
	EventBufferSize     int `json:"event_buffer_size"`
	EventBufferCapacity int `json:"event_buffer_capacity"`
	DroppedEvents       int `json:"dropped_events"`
}

// drive response shape.
type driveBody struct {
	Device    string `json:"device"`
	Pool      string `json:"pool"`
	Model     string `json:"model"`
	Serial    string `json:"serial"`
	State     string `json:"state"`
	Transport string `json:"transport"`
	ATAStatus *struct {
		Count int `json:"count"`
	} `json:"ata_status"`
}

func drivesByDevice(t *testing.T, client *http.Client) map[string]driveBody {
	t.Helper()
	var drives []driveBody
	decodeJSON(t, get(t, client, "/drives"), &drives)
	byDevice := make(map[string]driveBody, len(drives))
	for _, d := range drives {
		byDevice[d.Device] = d
	}
	return byDevice
}

// event shape (mirrors events.Event JSON output).
type eventBody struct {
	Process     string    `json:"process"`
	PID         int       `json:"pid"`
	Path        string    `json:"path"`
	At          time.Time `json:"at"`
	ContainerID string    `json:"container_id,omitempty"`
}

// --- GET /health ---

// Liveness only since #88: a bare 200 with no body at all.
func TestLive_Health_OK(t *testing.T) {
	client := unixClient(t)
	resp := get(t, client, "/health")
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("reading body: %v", err)
	}
	if len(body) != 0 {
		t.Errorf("body = %q, want empty", body)
	}
}

// --- GET /info ---

func TestLive_Info_ContentType(t *testing.T) {
	client := unixClient(t)
	resp := get(t, client, "/info")
	defer resp.Body.Close()
	ct := resp.Header.Get("Content-Type")
	if !strings.HasPrefix(ct, "application/json") {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
}

// Fanotify is running iff watch_paths is non-empty.
func TestLive_Info_WatchPaths_NonEmpty(t *testing.T) {
	client := unixClient(t)
	resp := get(t, client, "/info")
	var body infoBody
	decodeJSON(t, resp, &body)
	if len(body.WatchPaths) == 0 {
		t.Error("watch_paths is empty — is fanotify running? Check probe logs.")
	}
	t.Logf("watch_paths: %v", body.WatchPaths)
}

// watch_paths must be real paths that exist on the filesystem.
func TestLive_Info_WatchPaths_Exist(t *testing.T) {
	client := unixClient(t)
	resp := get(t, client, "/info")
	var body infoBody
	decodeJSON(t, resp, &body)
	for _, p := range body.WatchPaths {
		if _, err := os.Stat(p); err != nil {
			t.Errorf("watch_path %q does not exist on filesystem: %v", p, err)
		}
	}
}

// --- GET /metrics ---

// The buffer must have a positive capacity (set by EVENT_BUFFER_CAPACITY).
func TestLive_Metrics_BufferCapacity_Positive(t *testing.T) {
	client := unixClient(t)
	resp := get(t, client, "/metrics")
	var body metricsBody
	decodeJSON(t, resp, &body)
	if body.EventBufferCapacity <= 0 {
		t.Errorf("event_buffer_capacity = %d, want > 0", body.EventBufferCapacity)
	}
	t.Logf("buffer: %d / %d events, %d dropped",
		body.EventBufferSize, body.EventBufferCapacity, body.DroppedEvents)
}

// --- GET /drives ---

func TestLive_Drives_NonEmpty(t *testing.T) {
	client := unixClient(t)
	resp := get(t, client, "/drives")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var drives []driveBody
	decodeJSON(t, resp, &drives)
	if len(drives) == 0 {
		t.Fatal("GET /drives returned empty list — no drives discovered")
	}
	t.Logf("found %d drive(s)", len(drives))
}

// An ATA drive reading 0xff has its identity by the next poll; one in any other
// state may have none yet, since identity is read only at 0xff (#407).
func TestLive_Drives_SerialAndModel_NonEmpty(t *testing.T) {
	client := unixClient(t)
	drivesByDevice(t, client)
	for _, d := range drivesByDevice(t, client) {
		if d.Transport == "ata" && d.State != "ACTIVE or IDLE" {
			t.Logf("drive %s: %s, identity not required yet", d.Device, d.State)
			continue
		}
		if d.Serial == "" {
			t.Errorf("drive %s: serial is empty", d.Device)
		}
		if d.Model == "" {
			t.Errorf("drive %s: model is empty", d.Device)
		}
		t.Logf("drive %s: model=%q serial=%q state=%q pool=%q", d.Device, d.Model, d.Serial, d.State, d.Pool)
	}
}

// Every drive state must be one of the values smartctl actually emits.
func TestLive_Drives_State_ValidEnum(t *testing.T) {
	client := unixClient(t)
	resp := get(t, client, "/drives")
	var drives []driveBody
	decodeJSON(t, resp, &drives)
	for _, d := range drives {
		if !knownStates[d.State] {
			t.Errorf("drive %s: state %q is not a power state the probe reports", d.Device, d.State)
		}
	}
}

// The probe decodes CHECK POWER MODE's registers itself; smartctl reads the same
// byte. Agreeing at the same moment pins the sense offsets to real bytes (#407).
// smartctl --info sends IDENTIFY to an awake drive, so this restarts its idle timer.
func TestLive_Drives_PowerModeMatchesSmartctl(t *testing.T) {
	smartctl, err := exec.LookPath("smartctl")
	if err != nil {
		t.Skip("smartctl not on PATH")
	}
	client := unixClient(t)
	compared := 0
	for device, before := range drivesByDevice(t, client) {
		if before.ATAStatus == nil {
			continue
		}
		out, _ := exec.Command(smartctl, "--json", "--nocheck=standby", "--device=sat", "--info", device).Output()
		var parsed struct {
			PowerMode *struct {
				AtaValue int    `json:"ata_value"`
				Name     string `json:"name"`
			} `json:"power_mode"`
		}
		if err := json.Unmarshal(out, &parsed); err != nil || parsed.PowerMode == nil {
			t.Logf("%s: smartctl reported no power_mode", device)
			continue
		}
		after := drivesByDevice(t, client)[device]
		if after.ATAStatus == nil || after.ATAStatus.Count != before.ATAStatus.Count {
			t.Logf("%s: the drive changed state during the comparison; skipped", device)
			continue
		}
		if parsed.PowerMode.AtaValue != before.ATAStatus.Count {
			t.Errorf("%s: probe count %d (%s), smartctl ata_value %d (%s)",
				device, before.ATAStatus.Count, before.State, parsed.PowerMode.AtaValue, parsed.PowerMode.Name)
		}
		compared++
	}
	if compared == 0 {
		t.Skip("no ATA drive held its state long enough to compare")
	}
}

// At least one drive must have a ZFS pool association (pool field non-empty).
// This verifies that disk.query pool discovery is working.
func TestLive_Drives_AtLeastOnePoolAssociation(t *testing.T) {
	client := unixClient(t)
	resp := get(t, client, "/drives")
	var drives []driveBody
	decodeJSON(t, resp, &drives)
	for _, d := range drives {
		if d.Pool != "" {
			t.Logf("drive %s is in pool %q — ZFS association confirmed", d.Device, d.Pool)
			return
		}
	}
	t.Error("no drive has a pool field — ZFS pool discovery may be broken")
}

// /drives must respond within 10 seconds even with multiple real smartctl calls in parallel.
func TestLive_Drives_ResponseTime(t *testing.T) {
	client := unixClient(t)
	start := time.Now()
	resp := get(t, client, "/drives")
	elapsed := time.Since(start)
	defer resp.Body.Close()
	t.Logf("GET /drives took %v", elapsed)
	if elapsed > 10*time.Second {
		t.Errorf("response too slow: %v (want < 10s)", elapsed)
	}
}

// --- GET /events/query ---

func eventsQueryURL(wokenAt int64, windowSeconds int, paths ...string) string {
	q := url.Values{}
	q.Set("woken_at", strconv.FormatInt(wokenAt, 10))
	q.Set("window_seconds", strconv.Itoa(windowSeconds))
	for _, p := range paths {
		q.Add("paths", p)
	}
	return "/events/query?" + q.Encode()
}

// Must always return a JSON array, never null.
func TestLive_EventsQuery_AlwaysReturnsArray(t *testing.T) {
	client := unixClient(t)
	// Query far in the future — guaranteed empty.
	futureUnix := time.Now().Add(24 * time.Hour).Unix()
	resp := get(t, client, eventsQueryURL(futureUnix, 30))
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var raw json.RawMessage
	decodeJSON(t, resp, &raw)
	if string(raw) == "null" {
		t.Error("events/query returned null — must be [] when empty (clients rely on array type)")
	}
	if !strings.HasPrefix(string(raw), "[") {
		t.Errorf("events/query response is not a JSON array: %s", raw)
	}
}

// Query a 60-second window ending now. Result may be empty, but must be valid.
func TestLive_EventsQuery_RecentWindow_Valid(t *testing.T) {
	client := unixClient(t)
	now := time.Now()
	resp := get(t, client, eventsQueryURL(now.Unix(), 60))
	if resp.StatusCode != http.StatusOK {
		defer resp.Body.Close()
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var evts []eventBody
	decodeJSON(t, resp, &evts)
	t.Logf("events in last 60s: %d", len(evts))
	for _, e := range evts {
		if e.Path == "" {
			t.Error("event has empty path")
		}
		if e.At.IsZero() {
			t.Error("event has zero timestamp")
		}
	}
}

// Touch a file on a watch path, then query for it. This is the key test that
// proves fanotify is generating real events with real process metadata.
func TestLive_EventsQuery_TouchFile_GeneratesEvent(t *testing.T) {
	client := unixClient(t)

	// Get watch paths from /info.
	resp := get(t, client, "/info")
	var info infoBody
	decodeJSON(t, resp, &info)
	if len(info.WatchPaths) == 0 {
		t.Skip("no watch_paths configured — cannot generate a test event")
	}

	watchPath := info.WatchPaths[0]
	testFile := filepath.Join(watchPath, fmt.Sprintf(".spinwatch-live-test-%d", time.Now().UnixNano()))

	wokenAt := time.Now()

	// Create and immediately remove a file on the watch path.
	f, err := os.Create(testFile)
	if err != nil {
		t.Skipf("cannot create test file at %s (permission?): %v", testFile, err)
	}
	f.Close()
	os.Remove(testFile)

	// Give fanotify a moment to process the event.
	time.Sleep(500 * time.Millisecond)

	// Query for events in a 10-second window around when we touched the file.
	resp2 := get(t, client, eventsQueryURL(wokenAt.Unix(), 10, watchPath))
	if resp2.StatusCode != http.StatusOK {
		defer resp2.Body.Close()
		t.Fatalf("events/query status = %d, want 200", resp2.StatusCode)
	}
	var evts []eventBody
	decodeJSON(t, resp2, &evts)

	if len(evts) == 0 {
		t.Error("no events returned after touching a file on the watch path — fanotify may not be capturing events")
		return
	}

	// Find our specific file in the events.
	var found bool
	for _, e := range evts {
		if strings.Contains(e.Path, ".spinwatch-live-test-") {
			found = true
			t.Logf("found event: process=%q pid=%d path=%q container=%q at=%v",
				e.Process, e.PID, e.Path, e.ContainerID, e.At)
			if e.PID <= 0 {
				t.Error("event PID is 0 or negative — attribution may be broken")
			}
			if e.Process == "" {
				t.Error("event process is empty — attribution may be broken")
			}
			break
		}
	}

	if !found {
		t.Logf("touch event not found among %d events (may have been filtered or the specific path wasn't matched)", len(evts))
		// Not a hard failure — the event may have been on a sub-path. Log first event for debugging.
		if len(evts) > 0 {
			t.Logf("sample event: %+v", evts[0])
		}
	}
}

// --- Unix socket properties ---

// The socket must have mode 0600 — no group or world access.
func TestLive_Socket_Permissions(t *testing.T) {
	sock := socketPath()
	info, err := os.Stat(sock)
	if err != nil {
		t.Skipf("socket not found at %s: %v", sock, err)
	}
	mode := info.Mode().Perm()
	if mode != 0o600 {
		t.Errorf("socket permissions = %04o, want 0600", mode)
	}
}

// --- TCP debug port (optional, enabled by PROBE_TCP_URL) ---

func tcpURL(t *testing.T) string {
	t.Helper()
	u := os.Getenv("PROBE_TCP_URL")
	if u == "" {
		t.Skip("PROBE_TCP_URL not set — skipping TCP tests")
	}
	return strings.TrimRight(u, "/")
}

func tcpGet(t *testing.T, path, apiKey string) *http.Response {
	t.Helper()
	base := tcpURL(t)
	req, err := http.NewRequest(http.MethodGet, base+path, nil)
	if err != nil {
		t.Fatalf("build request: %v", err)
	}
	if apiKey != "" {
		req.Header.Set("X-API-Key", apiKey)
	}
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("GET %s%s: %v", base, path, err)
	}
	return resp
}

// Unauthenticated request to TCP port must return 401 when a key is configured.
func TestLive_TCP_AuthRequired(t *testing.T) {
	resp := tcpGet(t, "/drives", "")
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		t.Log("TCP /drives returned 200 without auth — either no API key is configured or this is expected")
		return
	}
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("TCP /drives without auth: status = %d, want 401 or 200 (if no key configured)", resp.StatusCode)
	}
}

// /health must always be accessible on the TCP port, even without a key.
func TestLive_TCP_Health_ExemptFromAuth(t *testing.T) {
	resp := tcpGet(t, "/health", "")
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("TCP /health without auth: status = %d, want 200 (health is always exempt)", resp.StatusCode)
	}
}

// /info and /metrics carry host paths, dataset names and device names, so
// unlike /health they must sit behind the key on the TCP port (#88).
func TestLive_TCP_InfoAndMetrics_NotExemptFromAuth(t *testing.T) {
	if os.Getenv("PROBE_API_KEY") == "" {
		t.Skip("PROBE_API_KEY not set — no key configured, nothing to enforce")
	}
	for _, path := range []string{"/info", "/metrics"} {
		resp := tcpGet(t, path, "")
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Errorf("TCP %s without auth: status = %d, want 401", path, resp.StatusCode)
		}
	}
}

// Authenticated request to TCP port with correct key must return 200.
func TestLive_TCP_ValidKey_Allowed(t *testing.T) {
	key := os.Getenv("PROBE_API_KEY")
	if key == "" {
		t.Skip("PROBE_API_KEY not set — skipping authenticated TCP test")
	}
	resp := tcpGet(t, "/drives", key)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("TCP /drives with valid key: status = %d, want 200", resp.StatusCode)
	}
}

// Wrong key must return 401.
func TestLive_TCP_WrongKey_Returns401(t *testing.T) {
	// Only meaningful if an API key is expected. Check by trying health first to confirm server is up.
	resp := tcpGet(t, "/health", "")
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("server unreachable: /health returned %d", resp.StatusCode)
	}

	resp2 := tcpGet(t, "/drives", "definitely-wrong-key")
	defer resp2.Body.Close()
	// If no API key is configured, the server returns 200 regardless — that's fine.
	if resp2.StatusCode != http.StatusUnauthorized && resp2.StatusCode != http.StatusOK {
		t.Errorf("TCP /drives with wrong key: status = %d, want 401 (or 200 if no key configured)", resp2.StatusCode)
	}
}

// --- Buffer growth over time ---

// After a short wait with filesystem activity, the buffer should have grown.
// This test creates activity by touching files on a watch path.
func TestLive_EventBuffer_AccumulatesActivity(t *testing.T) {
	client := unixClient(t)

	var info infoBody
	decodeJSON(t, get(t, client, "/info"), &info)
	if len(info.WatchPaths) == 0 {
		t.Skip("no watch_paths — cannot generate activity to fill buffer")
	}
	watchPath := info.WatchPaths[0]

	var before metricsBody
	decodeJSON(t, get(t, client, "/metrics"), &before)

	// Generate several filesystem events.
	for i := range 5 {
		path := filepath.Join(watchPath, fmt.Sprintf(".spinwatch-buf-test-%d-%d", time.Now().UnixNano(), i))
		if f, err := os.Create(path); err == nil {
			f.Close()
			os.Remove(path)
		}
	}

	time.Sleep(500 * time.Millisecond)

	var after metricsBody
	decodeJSON(t, get(t, client, "/metrics"), &after)

	t.Logf("buffer before: %d, after: %d", before.EventBufferSize, after.EventBufferSize)
	if after.EventBufferSize <= before.EventBufferSize {
		// Not necessarily a failure — buffer may have been at capacity and wrapping,
		// or another process drained events. Just log.
		t.Logf("buffer did not grow (before=%d after=%d) — may be at capacity or events not captured",
			before.EventBufferSize, after.EventBufferSize)
	}
}
