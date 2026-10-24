package server

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/events/capture"
	"github.com/justo/spinwatch/src/probe/internal/journal"
	"github.com/justo/spinwatch/src/probe/internal/placement"
	"github.com/justo/spinwatch/src/probe/internal/txg"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

// --- test helpers ---

var discardLog = slog.New(slog.NewTextHandler(io.Discard, nil))

func defaultOpts() Config {
	return Config{
		Buffer:     events.NewBuffer(100),
		WatchPaths: func() []string { return nil },
		MountTable: func() map[string]string { return nil },
		State:      func(string) (string, error) { return "ACTIVE", nil },
		Inventory: func(device string) (drives.DiskInfo, error) {
			return drives.DiskInfo{Device: device, Model: "TestModel", Serial: "SN001"}, nil
		},
		Standby:   func(string) error { return nil },
		Pools:     func() map[string]string { return nil },
		Transport: func(string) drives.Transport { return drives.TransportATA },
		Log:       discardLog,
	}
}

func buildServer(opts Config) *Server {
	if opts.Log == nil {
		opts.Log = discardLog
	}
	return New(opts)
}

func doGet(t *testing.T, h http.Handler, rawURL string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, rawURL, nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func mustDecodeJSON(t *testing.T, w *httptest.ResponseRecorder, v any) {
	t.Helper()
	if err := json.NewDecoder(w.Body).Decode(v); err != nil {
		t.Fatalf("JSON decode failed: %v (body: %s)", err, w.Body.String())
	}
}

// eventsQueryURL builds a /events/query URL from parts.
func eventsQueryURL(wokenAt int64, windowSeconds int, paths ...string) string {
	q := url.Values{}
	q.Set("woken_at", strconv.FormatInt(wokenAt, 10))
	if windowSeconds >= 0 {
		q.Set("window_seconds", strconv.Itoa(windowSeconds))
	}
	for _, p := range paths {
		q.Add("paths", p)
	}
	return "/events/query?" + q.Encode()
}

// --- /events/drain ---

func TestEventsDrain_ReturnsEventsAndCursor(t *testing.T) {
	opts := defaultOpts()
	now := time.Now()
	for range 3 {
		opts.Buffer.Add(events.Event{Process: "p", Path: "/data/file", Op: "read", At: now})
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/events/drain")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var resp struct {
		Events  []events.Event `json:"events"`
		NextSeq uint64         `json:"next_seq"`
		Dropped uint64         `json:"dropped"`
	}
	mustDecodeJSON(t, w, &resp)
	if len(resp.Events) != 3 {
		t.Errorf("events len = %d, want 3", len(resp.Events))
	}
	if resp.NextSeq != 3 {
		t.Errorf("next_seq = %d, want 3", resp.NextSeq)
	}
}

func TestEventsDrain_SinceSeqAdvances(t *testing.T) {
	opts := defaultOpts()
	now := time.Now()
	for range 5 {
		opts.Buffer.Add(events.Event{Process: "p", Path: "/data/file", Op: "read", At: now})
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/events/drain?since_seq=2")
	var resp struct {
		Events  []events.Event `json:"events"`
		NextSeq uint64         `json:"next_seq"`
	}
	mustDecodeJSON(t, w, &resp)
	if len(resp.Events) != 3 || resp.NextSeq != 5 {
		t.Errorf("since_seq=2: got %d events, next_seq=%d; want 3 events, next_seq=5", len(resp.Events), resp.NextSeq)
	}
}

func TestEventsDrain_InvalidSinceSeq(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/events/drain?since_seq=notanumber")
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestEventsDrain_PathAllowlistEnforced(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return []string{"/data"} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/events/drain?paths=/etc")
	if w.Code != http.StatusForbidden {
		t.Errorf("status = %d, want 403", w.Code)
	}
}

// --- isAllowedPath ---

func TestIsAllowedPath(t *testing.T) {
	watchPaths := []string{"/mnt/data", "/tank/shared"}

	tests := []struct {
		path string
		want bool
	}{
		// Exact matches.
		{"/mnt/data", true},
		{"/tank/shared", true},
		// Sub-paths (prefix + "/").
		{"/mnt/data/file.txt", true},
		{"/mnt/data/sub/dir/file", true},
		{"/tank/shared/projects", true},
		// No match.
		{"/other/path", false},
		{"/mnt", false},
		// Prefix without slash — should NOT match "/mnt/data" as "/mntdata/...".
		{"/mntdata/file", false},
		// Sibling path.
		{"/mnt/data2/file", false},
		// Empty path.
		{"", false},
		// Path that is a parent of a watch path.
		{"/tank", false},
	}

	for _, tc := range tests {
		t.Run(tc.path, func(t *testing.T) {
			got := isAllowedPath(tc.path, watchPaths)
			if got != tc.want {
				t.Errorf("isAllowedPath(%q, ...) = %v, want %v", tc.path, got, tc.want)
			}
		})
	}
}

func TestIsAllowedPath_EmptyWatchPaths(t *testing.T) {
	if isAllowedPath("/anything", []string{}) {
		t.Error("empty watchPaths: expected false")
	}
}

// --- GET /drives ---

func TestHandleDrives_NoDevices_ReturnsEmptyArray(t *testing.T) {
	opts := defaultOpts()
	// Empty allowlist + empty pools → no devices.
	opts.Pools = func() map[string]string { return map[string]string{} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")

	if w.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", w.Code)
	}
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
	var drives []Drive
	mustDecodeJSON(t, w, &drives)
	if len(drives) != 0 {
		t.Errorf("expected empty array, got %v", drives)
	}
}

func TestHandleDrives_AllowlistDevices_Returned(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "tank"} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")

	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)
	if len(driveList) != 1 {
		t.Fatalf("expected 1 drive, got %d: %v", len(driveList), driveList)
	}
	d := driveList[0]
	if d.Device != "/dev/sda" {
		t.Errorf("Device: got %q, want /dev/sda", d.Device)
	}
	if d.Pool != "tank" {
		t.Errorf("Pool: got %q, want tank", d.Pool)
	}
	if d.State != "ACTIVE" {
		t.Errorf("State: got %q, want ACTIVE", d.State)
	}
}

func TestHandleDrives_AllowlistIgnoresPools(t *testing.T) {
	// Allowlist non-empty: only allowlist devices are queried, not pool devices.
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.Pools = func() map[string]string {
		return map[string]string{"/dev/sdb": "otherpool"}
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)

	if len(driveList) != 1 {
		t.Fatalf("allowlist=sda: expected 1 drive, got %d: %v", len(driveList), driveList)
	}
	if driveList[0].Device != "/dev/sda" {
		t.Errorf("wrong device returned: %q", driveList[0].Device)
	}
}

func TestHandleDrives_NoPools_NoAllowlist_ReturnsEmpty(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = func() map[string]string { return nil }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)
	if len(driveList) != 0 {
		t.Errorf("no pools, no allowlist: expected empty, got %v", driveList)
	}
}

func TestHandleDrives_StateFnError_DeviceSkipped(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.State = func(string) (string, error) {
		return "", io.ErrUnexpectedEOF
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)
	if len(driveList) != 0 {
		t.Errorf("stateFn error: device should be skipped, got %v", driveList)
	}
}

func TestHandleDrives_InventoryFnError_DeviceSkipped(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.Inventory = func(string) (drives.DiskInfo, error) {
		return drives.DiskInfo{}, io.ErrUnexpectedEOF
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)
	if len(driveList) != 0 {
		t.Errorf("inventoryFn error: device should be skipped, got %v", driveList)
	}
}

func TestHandleDrives_PartialFailure_OtherDevicesIncluded(t *testing.T) {
	// Two devices: one stateFn fails, one succeeds.
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda", "/dev/sdb"}
	opts.State = func(device string) (string, error) {
		if device == "/dev/sda" {
			return "", io.ErrUnexpectedEOF
		}
		return "ACTIVE", nil
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)
	if len(driveList) != 1 {
		t.Fatalf("partial failure: expected 1 drive (sdb), got %d: %v", len(driveList), driveList)
	}
	if driveList[0].Device != "/dev/sdb" {
		t.Errorf("wrong device: got %q, want /dev/sdb", driveList[0].Device)
	}
}

func TestHandleDrives_MultipleDevices_AllReturned(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda", "/dev/sdb", "/dev/sdc"}
	opts.Pools = func() map[string]string {
		return map[string]string{
			"/dev/sda": "tank",
			"/dev/sdb": "tank",
			"/dev/sdc": "backup",
		}
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)
	if len(driveList) != 3 {
		t.Errorf("expected 3 drives, got %d: %v", len(driveList), driveList)
	}
}

func TestHandleDrives_DriveFieldsPopulated(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "mypool"} }
	opts.State = func(string) (string, error) { return "STANDBY", nil }
	opts.Inventory = func(device string) (drives.DiskInfo, error) {
		return drives.DiskInfo{Device: device, Model: "My Model", Serial: "SERIAL123"}, nil
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)

	if len(driveList) != 1 {
		t.Fatalf("expected 1 drive, got %d", len(driveList))
	}
	d := driveList[0]
	if d.Model != "My Model" {
		t.Errorf("Model: got %q", d.Model)
	}
	if d.Serial != "SERIAL123" {
		t.Errorf("Serial: got %q", d.Serial)
	}
	if d.Pool != "mypool" {
		t.Errorf("Pool: got %q", d.Pool)
	}
	if d.State != "STANDBY" {
		t.Errorf("State: got %q", d.State)
	}
}

func TestHandleDrives_DeviceNotInPools_PoolFieldEmpty(t *testing.T) {
	// Device in allowlist but not in pools map — Pool should be "".
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.Pools = func() map[string]string { return map[string]string{} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)

	if len(driveList) != 1 {
		t.Fatalf("expected 1 drive, got %d", len(driveList))
	}
	if driveList[0].Pool != "" {
		t.Errorf("Pool should be empty for device not in pools, got %q", driveList[0].Pool)
	}
}

// --- GET /pools ---

func TestHandlePools_ReturnsHealthPerPool(t *testing.T) {
	opts := defaultOpts()
	opts.PoolNames = func() []string { return []string{"tank", "pool2"} }
	opts.PoolStatus = func(pool string) (zfs.PoolStatus, error) {
		if pool == "pool2" {
			return zfs.PoolStatus{
				Name:       pool,
				Health:     "DEGRADED",
				StatusText: "One or more devices are faulted.",
				ErrorsText: "No known data errors",
				Vdevs: []zfs.Vdev{
					{Device: "/dev/sda1", State: "FAULTED", Read: 86, Cksum: 23, Note: "too many errors"},
					{Device: "/dev/sdc1", State: "ONLINE"},
				},
			}, nil
		}
		return zfs.PoolStatus{Name: pool, Health: "ONLINE"}, nil
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/pools")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
	var pools []Pool
	mustDecodeJSON(t, w, &pools)
	if len(pools) != 2 {
		t.Fatalf("expected 2 pools, got %d: %v", len(pools), pools)
	}
	if pools[0].Name != "tank" || pools[0].Health != "ONLINE" {
		t.Errorf("pools[0] = %+v, want {tank ONLINE}", pools[0])
	}
	if pools[1].Name != "pool2" || pools[1].Health != "DEGRADED" {
		t.Errorf("pools[1] = %+v, want {pool2 DEGRADED}", pools[1])
	}
	// The vdev list is the point of #209: health alone cannot name the drive.
	if len(pools[1].Vdevs) != 2 {
		t.Fatalf("degraded pool carried %d vdevs, want 2", len(pools[1].Vdevs))
	}
	if pools[1].Vdevs[0].Device != "/dev/sda1" || pools[1].Vdevs[0].State != "FAULTED" {
		t.Errorf("vdev[0] = %+v, want /dev/sda1 FAULTED", pools[1].Vdevs[0])
	}
	if pools[1].Vdevs[0].Note != "too many errors" {
		t.Errorf("vdev note = %q, want \"too many errors\"", pools[1].Vdevs[0].Note)
	}
	if pools[1].StatusText == "" {
		t.Error("StatusText empty — the explanation of why a pool is degraded is lost")
	}
}

func TestHandlePools_HealthFnError_PoolOmitted(t *testing.T) {
	opts := defaultOpts()
	opts.PoolNames = func() []string { return []string{"tank", "pool2"} }
	opts.PoolStatus = func(pool string) (zfs.PoolStatus, error) {
		if pool == "tank" {
			return zfs.PoolStatus{}, io.ErrUnexpectedEOF
		}
		return zfs.PoolStatus{Name: pool, Health: "ONLINE"}, nil
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/pools")
	var pools []Pool
	mustDecodeJSON(t, w, &pools)
	if len(pools) != 1 || pools[0].Name != "pool2" {
		t.Errorf("failing pool should be omitted: got %v, want [{pool2 ONLINE}]", pools)
	}
}

func TestHandlePools_NoPools_ReturnsEmptyArray(t *testing.T) {
	opts := defaultOpts()
	opts.PoolNames = func() []string { return nil }
	opts.PoolStatus = func(p string) (zfs.PoolStatus, error) {
		return zfs.PoolStatus{Name: p, Health: "ONLINE"}, nil
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/pools")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("no pools: got %s, want [] (not null — clients rely on array type)", body)
	}
}

func TestHandlePools_NilFns_ReturnsEmptyArray(t *testing.T) {
	h := buildServer(defaultOpts()).Handler() // poolNamesFn/poolStatusFn are nil
	w := doGet(t, h, "/pools")
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("nil pool fns: got %s, want [] (not null)", body)
	}
}

// --- GET /events/query ---

func TestHandleEventsQuery_MissingWokenAt_Returns400(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/events/query")
	if w.Code != http.StatusBadRequest {
		t.Errorf("missing woken_at: status = %d, want 400", w.Code)
	}
}

func TestHandleEventsQuery_InvalidWokenAt_Returns400(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/events/query?woken_at=notanumber")
	if w.Code != http.StatusBadRequest {
		t.Errorf("invalid woken_at: status = %d, want 400", w.Code)
	}
}

func TestHandleEventsQuery_InvalidWindowSeconds_Returns400(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/events/query?woken_at=1000000&window_seconds=abc")
	if w.Code != http.StatusBadRequest {
		t.Errorf("invalid window_seconds: status = %d, want 400", w.Code)
	}
}

func TestHandleEventsQuery_ValidRequest_ReturnsOK(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, eventsQueryURL(1000000, 30, "/data"))
	if w.Code != http.StatusOK {
		t.Errorf("valid request: status = %d, want 200", w.Code)
	}
}

func TestHandleEventsQuery_NoMatchingEvents_ReturnsEmptyArray(t *testing.T) {
	// Empty buffer → query must return [] not null (nil slice was the bug).
	opts := defaultOpts()
	h := buildServer(opts).Handler()
	w := doGet(t, h, eventsQueryURL(1000000, 60, "/data"))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var raw json.RawMessage
	mustDecodeJSON(t, w, &raw)
	if string(raw) != "[]" {
		t.Errorf("empty events: got %s, want [] (not null — clients rely on array type)", raw)
	}
}

func TestHandleEventsQuery_MatchingEvents_Returned(t *testing.T) {
	buf := events.NewBuffer(100)
	at := time.Unix(1000000, 0)
	buf.Add(events.Event{
		Process: "testproc",
		PID:     42,
		Path:    "/data/file.txt",
		At:      at,
	})

	opts := defaultOpts()
	opts.Buffer = buf
	h := buildServer(opts).Handler()

	w := doGet(t, h, eventsQueryURL(at.Unix(), 60, "/data/"))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var evts []events.Event
	mustDecodeJSON(t, w, &evts)
	if len(evts) != 1 {
		t.Fatalf("expected 1 event, got %d: %v", len(evts), evts)
	}
	if evts[0].Process != "testproc" || evts[0].PID != 42 {
		t.Errorf("wrong event: %+v", evts[0])
	}
}

func TestHandleEventsQuery_WokenAtEpoch_IsValid(t *testing.T) {
	// woken_at=0 is a valid Unix timestamp (epoch).
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, eventsQueryURL(0, 30, "/data"))
	if w.Code != http.StatusOK {
		t.Errorf("woken_at=0: status = %d, want 200", w.Code)
	}
}

func TestHandleEventsQuery_WindowSecondsDefault_IsThirty(t *testing.T) {
	// Window of 30s means events at ±30s from woken_at are included.
	// We verify this by placing an event 29s before and another 31s before.
	buf := events.NewBuffer(100)
	at := time.Unix(1000000, 0)
	buf.Add(events.Event{Path: "/data/in", At: at.Add(-29 * time.Second)})
	buf.Add(events.Event{Path: "/data/out", At: at.Add(-31 * time.Second)})

	opts := defaultOpts()
	opts.Buffer = buf
	h := buildServer(opts).Handler()

	// Omit window_seconds → defaults to 30.
	q := url.Values{}
	q.Set("woken_at", strconv.FormatInt(at.Unix(), 10))
	q.Add("paths", "/data/")
	w := doGet(t, h, "/events/query?"+q.Encode())

	var evts []events.Event
	mustDecodeJSON(t, w, &evts)
	if len(evts) != 1 {
		t.Errorf("default window=30s: expected 1 event (in-window), got %d: %v", len(evts), evts)
	}
	if len(evts) > 0 && evts[0].Path != "/data/in" {
		t.Errorf("wrong event: %s", evts[0].Path)
	}
}

func TestHandleEventsQuery_WindowSecondsZero_DefaultsToThirty(t *testing.T) {
	buf := events.NewBuffer(100)
	at := time.Unix(1000000, 0)
	// Event at 29s before — inside 30s window, outside 0s window.
	buf.Add(events.Event{Path: "/data/f", At: at.Add(-29 * time.Second)})

	opts := defaultOpts()
	opts.Buffer = buf
	h := buildServer(opts).Handler()

	w := doGet(t, h, eventsQueryURL(at.Unix(), 0, "/data/"))
	var evts []events.Event
	mustDecodeJSON(t, w, &evts)
	// window_seconds=0 is reset to 30 → event at -29s is included.
	if len(evts) != 1 {
		t.Errorf("window_seconds=0 → 30: expected 1 event, got %d: %v", len(evts), evts)
	}
}

func TestHandleEventsQuery_NegativeWindowSeconds_DefaultsToThirty(t *testing.T) {
	buf := events.NewBuffer(100)
	at := time.Unix(1000000, 0)
	buf.Add(events.Event{Path: "/data/f", At: at.Add(-29 * time.Second)})

	opts := defaultOpts()
	opts.Buffer = buf
	h := buildServer(opts).Handler()

	w := doGet(t, h, eventsQueryURL(at.Unix(), -10, "/data/"))
	var evts []events.Event
	mustDecodeJSON(t, w, &evts)
	if len(evts) != 1 {
		t.Errorf("window_seconds=-10 → 30: expected 1 event, got %d", len(evts))
	}
}

func TestHandleEventsQuery_WindowSecondsClamped_To300(t *testing.T) {
	buf := events.NewBuffer(100)
	at := time.Unix(1000000, 0)
	// Event 295s before: inside 300s window, outside 30s window.
	buf.Add(events.Event{Path: "/data/f", At: at.Add(-295 * time.Second)})

	opts := defaultOpts()
	opts.Buffer = buf
	h := buildServer(opts).Handler()

	// window_seconds=9999 must be clamped to 300, which includes the -295s event.
	w := doGet(t, h, eventsQueryURL(at.Unix(), 9999, "/data/"))
	var evts []events.Event
	mustDecodeJSON(t, w, &evts)
	if len(evts) != 1 {
		t.Errorf("window_seconds clamped to 300: expected 1 event at -295s, got %d", len(evts))
	}
}

func TestHandleEventsQuery_WindowSeconds300_NotClamped(t *testing.T) {
	buf := events.NewBuffer(100)
	at := time.Unix(1000000, 0)
	buf.Add(events.Event{Path: "/data/f", At: at.Add(-295 * time.Second)})

	opts := defaultOpts()
	opts.Buffer = buf
	h := buildServer(opts).Handler()

	// window_seconds=300 is exactly the max; not clamped.
	w := doGet(t, h, eventsQueryURL(at.Unix(), 300, "/data/"))
	var evts []events.Event
	mustDecodeJSON(t, w, &evts)
	if len(evts) != 1 {
		t.Errorf("window_seconds=300 (max): expected 1 event at -295s, got %d", len(evts))
	}
}

func TestHandleEventsQuery_PathNotInWatchList_Returns403(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return []string{"/data"} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, eventsQueryURL(1000000, 30, "/other/path"))
	if w.Code != http.StatusForbidden {
		t.Errorf("path not in watch list: status = %d, want 403", w.Code)
	}
}

func TestHandleEventsQuery_PathExactlyInWatchList_Returns200(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return []string{"/data"} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, eventsQueryURL(1000000, 30, "/data"))
	if w.Code != http.StatusOK {
		t.Errorf("exact watch path: status = %d, want 200", w.Code)
	}
}

func TestHandleEventsQuery_PathUnderWatchList_Returns200(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return []string{"/data"} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, eventsQueryURL(1000000, 30, "/data/subdir"))
	if w.Code != http.StatusOK {
		t.Errorf("sub-path of watch path: status = %d, want 200", w.Code)
	}
}

func TestHandleEventsQuery_EmptyWatchPaths_AllPathsAllowed(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return nil }
	h := buildServer(opts).Handler()

	// Any path is allowed when watchPaths is empty.
	w := doGet(t, h, eventsQueryURL(1000000, 30, "/arbitrary/path"))
	if w.Code != http.StatusOK {
		t.Errorf("empty watchPaths: status = %d, want 200", w.Code)
	}
}

func TestHandleEventsQuery_MultiplePathsAllValid_Returns200(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return []string{"/data", "/tank"} }
	h := buildServer(opts).Handler()

	q := url.Values{}
	q.Set("woken_at", "1000000")
	q.Add("paths", "/data/files")
	q.Add("paths", "/tank/shared")
	w := doGet(t, h, "/events/query?"+q.Encode())
	if w.Code != http.StatusOK {
		t.Errorf("multiple valid paths: status = %d, want 200", w.Code)
	}
}

func TestHandleEventsQuery_OneInvalidPath_Returns403(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return []string{"/data"} }
	h := buildServer(opts).Handler()

	q := url.Values{}
	q.Set("woken_at", "1000000")
	q.Add("paths", "/data/files")  // valid
	q.Add("paths", "/other/stuff") // invalid
	w := doGet(t, h, "/events/query?"+q.Encode())
	if w.Code != http.StatusForbidden {
		t.Errorf("one invalid path: status = %d, want 403", w.Code)
	}
}

func TestHandleEventsQuery_ContentType(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, eventsQueryURL(1000000, 30, "/data"))
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
}

// --- POST /sleep ---

func doPost(t *testing.T, h http.Handler, rawURL string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, rawURL, nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func TestHandleSleep_MissingDevice_Returns400(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doPost(t, h, "/sleep")
	if w.Code != http.StatusBadRequest {
		t.Errorf("missing device: status = %d, want 400", w.Code)
	}
}

func TestHandleSleep_EmptyDevice_Returns400(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doPost(t, h, "/sleep?device=")
	if w.Code != http.StatusBadRequest {
		t.Errorf("empty device: status = %d, want 400", w.Code)
	}
}

func TestHandleSleep_UnknownDevice_Returns404(t *testing.T) {
	// Allowlist set to /dev/sda; client asks for /dev/sdb.
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	called := false
	opts.Standby = func(string) error { called = true; return nil }
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/sleep?device=/dev/sdb")
	if w.Code != http.StatusNotFound {
		t.Errorf("unknown device: status = %d, want 404", w.Code)
	}
	if called {
		t.Error("standbyFn must not be called for an unmanaged device")
	}
}

func TestHandleSleep_NonRotationalDevice_Returns404(t *testing.T) {
	// No allowlist; pool device exists but rotationalFn says SSD → must be 404.
	opts := defaultOpts()
	opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "flash"} }
	opts.Rotational = func(string) bool { return false }
	called := false
	opts.Standby = func(string) error { called = true; return nil }
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/sleep?device=/dev/sda")
	if w.Code != http.StatusNotFound {
		t.Errorf("SSD device: status = %d, want 404", w.Code)
	}
	if called {
		t.Error("standbyFn must not be called for a non-rotational device")
	}
}

func TestHandleSleep_AllowlistedDevice_Returns204(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "tank"} }
	var gotDevice string
	opts.Standby = func(d string) error { gotDevice = d; return nil }
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/sleep?device=/dev/sda")
	if w.Code != http.StatusNoContent {
		t.Errorf("allowlisted device: status = %d, want 204 (body: %s)", w.Code, w.Body.String())
	}
	if gotDevice != "/dev/sda" {
		t.Errorf("standbyFn called with %q, want /dev/sda", gotDevice)
	}
}

func TestHandleSleep_RotationalDevice_Returns204(t *testing.T) {
	// No allowlist; rotational pool device should be accepted.
	opts := defaultOpts()
	opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "tank"} }
	opts.Rotational = func(string) bool { return true }
	called := false
	opts.Standby = func(string) error { called = true; return nil }
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/sleep?device=/dev/sda")
	if w.Code != http.StatusNoContent {
		t.Errorf("rotational pool device: status = %d, want 204", w.Code)
	}
	if !called {
		t.Error("standbyFn must be called for a managed rotational device")
	}
}

func TestHandleSleep_StandbyFnError_Returns500WithBody(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.Standby = func(string) error { return io.ErrUnexpectedEOF }
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/sleep?device=/dev/sda")
	if w.Code != http.StatusInternalServerError {
		t.Errorf("standby failure: status = %d, want 500", w.Code)
	}
	if !strings.Contains(w.Body.String(), "unexpected EOF") {
		t.Errorf("error body should include hdparm error, got: %q", w.Body.String())
	}
}

func TestHandleSleep_DeviceWithSpecialCharsInPath_StillValidated(t *testing.T) {
	// A URL-encoded device path is decoded by the mux; validation uses the
	// decoded string against resolveDevices(). Confirms an arbitrary string
	// can't bypass the membership check.
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/disk/by-id/wwn-0x5000c500abc"}
	var gotDevice string
	opts.Standby = func(d string) error { gotDevice = d; return nil }
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/sleep?device=%2Fdev%2Fdisk%2Fby-id%2Fwwn-0x5000c500abc")
	if w.Code != http.StatusNoContent {
		t.Fatalf("encoded path: status = %d, want 204 (body: %s)", w.Code, w.Body.String())
	}
	if gotDevice != "/dev/disk/by-id/wwn-0x5000c500abc" {
		t.Errorf("URL decoding broken: got %q", gotDevice)
	}
}

func TestHandleSleep_GetMethod_Returns405(t *testing.T) {
	// /sleep only accepts POST. A GET should not be routed to the handler;
	// http.ServeMux returns 405 for a route registered POST-only.
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/sleep?device=/dev/sda")
	if w.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET /sleep: status = %d, want 405", w.Code)
	}
}

func TestAuthMiddleware_Sleep_RequiresToken(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "secret123"
	opts.Allowlist = []string{"/dev/sda"}
	s := buildServer(opts)
	h := s.authMiddleware(s.Handler())

	req := httptest.NewRequest(http.MethodPost, "/sleep?device=/dev/sda", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Errorf("POST /sleep without token: status = %d, want 401", w.Code)
	}
}

func TestAuthMiddleware_Sleep_ValidTokenAllowed(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "secret123"
	opts.Allowlist = []string{"/dev/sda"}
	called := false
	opts.Standby = func(string) error { called = true; return nil }
	s := buildServer(opts)
	h := s.authMiddleware(s.Handler())

	req := httptest.NewRequest(http.MethodPost, "/sleep?device=/dev/sda", nil)
	req.Header.Set("X-API-Key", "secret123")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != http.StatusNoContent {
		t.Errorf("POST /sleep with valid key: status = %d, want 204", w.Code)
	}
	if !called {
		t.Error("standbyFn not called despite successful auth")
	}
}

// --- POST /loglevel ---

func TestHandleLogLevel_ValidLevel_SetsAndReturns204(t *testing.T) {
	lv := new(slog.LevelVar)
	lv.Set(slog.LevelInfo)
	opts := defaultOpts()
	opts.LogLevel = lv
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/loglevel?level=debug")
	if w.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", w.Code)
	}
	if lv.Level() != slog.LevelDebug {
		t.Errorf("level = %v, want debug", lv.Level())
	}
}

func TestHandleLogLevel_MissingLevel_Returns400(t *testing.T) {
	opts := defaultOpts()
	opts.LogLevel = new(slog.LevelVar)
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/loglevel")
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
}

func TestHandleLogLevel_InvalidLevel_Returns400(t *testing.T) {
	lv := new(slog.LevelVar)
	lv.Set(slog.LevelInfo)
	opts := defaultOpts()
	opts.LogLevel = lv
	h := buildServer(opts).Handler()

	w := doPost(t, h, "/loglevel?level=bogus")
	if w.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", w.Code)
	}
	if lv.Level() != slog.LevelInfo {
		t.Errorf("level changed to %v on invalid input, want unchanged info", lv.Level())
	}
}

func TestHandleLogLevel_NilLevelVar_Returns503(t *testing.T) {
	// logLevel left nil → endpoint reports it is not configurable.
	h := buildServer(defaultOpts()).Handler()

	w := doPost(t, h, "/loglevel?level=debug")
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503", w.Code)
	}
}

func TestParseLevel(t *testing.T) {
	cases := map[string]struct {
		want slog.Level
		ok   bool
	}{
		"debug":   {slog.LevelDebug, true},
		"INFO":    {slog.LevelInfo, true},
		" warn ":  {slog.LevelWarn, true},
		"warning": {slog.LevelWarn, true},
		"error":   {slog.LevelError, true},
		"bogus":   {0, false},
		"":        {0, false},
	}
	for in, want := range cases {
		got, ok := ParseLevel(in)
		if ok != want.ok || (ok && got != want.want) {
			t.Errorf("ParseLevel(%q) = (%v, %v), want (%v, %v)", in, got, ok, want.want, want.ok)
		}
	}
}

// --- GET /health ---

func TestHandleHealth_ReturnsBare200(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/health")

	if w.Code != http.StatusOK {
		t.Errorf("status = %d, want 200", w.Code)
	}
	if body := w.Body.String(); body != "" {
		t.Errorf("body = %q, want empty — /health is liveness only (#88)", body)
	}
}

// Everything the combined /health used to disclose without credentials must be
// gone from it. /health is the one auth-exempt route, so a regression here
// re-opens unauthenticated disclosure of host paths and dataset names.
func TestHandleHealth_CarriesNoPayload(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return []string{"/mnt/tank"} }
	opts.MountTable = func() map[string]string { return map[string]string{"/mnt/tank": "tank"} }
	h := buildServer(opts).Handler()

	raw := doGet(t, h, "/health").Body.String()
	for _, leak := range []string{"watch_paths", "mount_table", "monitored_devices", "placement", "compat", "event_buffer"} {
		if strings.Contains(raw, leak) {
			t.Errorf("/health leaks %q: %s", leak, raw)
		}
	}
}

// --- GET /info ---

func TestHandleInfo_ContentType(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/info")
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
}

func TestHandleInfo_WatchPaths(t *testing.T) {
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return []string{"/data", "/tank/shared"} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/info")
	var body map[string]any
	mustDecodeJSON(t, w, &body)

	rawPaths, _ := body["watch_paths"].([]any)
	var paths []string
	for _, p := range rawPaths {
		paths = append(paths, p.(string))
	}
	sort.Strings(paths)
	if len(paths) != 2 || paths[0] != "/data" || paths[1] != "/tank/shared" {
		t.Errorf("watch_paths = %v, want [/data /tank/shared]", paths)
	}
}

func TestHandleInfo_MountTable(t *testing.T) {
	opts := defaultOpts()
	opts.MountTable = func() map[string]string {
		return map[string]string{"/mnt/tank": "tank", "/mnt/tank/shared": "tank/shared"}
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/info")
	var body map[string]any
	mustDecodeJSON(t, w, &body)

	table, _ := body["mount_table"].(map[string]any)
	if len(table) != 2 || table["/mnt/tank"] != "tank" || table["/mnt/tank/shared"] != "tank/shared" {
		t.Errorf("mount_table = %v, want {/mnt/tank: tank, /mnt/tank/shared: tank/shared}", table)
	}
}

func TestHandleInfo_NilMountTable_ReturnsEmptyObject(t *testing.T) {
	// mount_table must be {} not null when the table is nil.
	opts := defaultOpts()
	opts.MountTable = func() map[string]string { return nil }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/info")
	var body map[string]json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body["mount_table"]) != "{}" {
		t.Errorf("mount_table with nil fn: got %s, want {} (not null)", body["mount_table"])
	}
}

func TestHandleInfo_Placement(t *testing.T) {
	opts := defaultOpts()
	srv := buildServer(opts)
	srv.SetPlacement(func() []placement.Fact {
		return []placement.Fact{{Kind: placement.SystemDataset, Pool: "pool2", Dataset: "pool2/.system", Path: "/var/db/system"}}
	})

	w := doGet(t, srv.Handler(), "/info")
	var body map[string]any
	mustDecodeJSON(t, w, &body)

	facts, _ := body["placement"].([]any)
	if len(facts) != 1 {
		t.Fatalf("placement = %v, want one fact", body["placement"])
	}
	f, _ := facts[0].(map[string]any)
	if f["kind"] != "system_dataset" || f["pool"] != "pool2" || f["dataset"] != "pool2/.system" {
		t.Errorf("placement fact = %v, want the pool2 system dataset", f)
	}
}

// Absent placement support and "looked, found nothing" must stay
// distinguishable: a probe that has the field always emits an array.
func TestHandleInfo_NoPlacementCollector_ReturnsEmptyArray(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/info")
	var body map[string]json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body["placement"]) != "[]" {
		t.Errorf("placement with no collector: got %s, want [] (not null)", body["placement"])
	}
}

func TestHandleInfo_PoolAccess(t *testing.T) {
	opts := defaultOpts()
	h := buildServer(opts).Handler()
	var body map[string]json.RawMessage
	mustDecodeJSON(t, doGet(t, h, "/info"), &body)
	if _, present := body["pool_access"]; present {
		t.Errorf("pool_access with no reporter: got %s, want the key absent", body["pool_access"])
	}

	opts.PoolAccess = func() []capture.PoolAccess {
		return []capture.PoolAccess{{Pool: "pool2", Status: capture.AccessNotAdded,
			Unwatched: []capture.DatasetAccess{{Dataset: "pool2", Mountpoint: "/mnt/pool2", Grantable: true}}}}
	}
	h = buildServer(opts).Handler()
	var withAccess map[string]any
	mustDecodeJSON(t, doGet(t, h, "/info"), &withAccess)
	pools, _ := withAccess["pool_access"].([]any)
	if len(pools) != 1 {
		t.Fatalf("pool_access = %v, want one pool", withAccess["pool_access"])
	}
	if p, _ := pools[0].(map[string]any); p["pool"] != "pool2" || p["status"] != "not_added" {
		t.Errorf("pool_access[0] = %v, want pool2 not_added", p)
	}
}

// Buffer counters belong to /metrics now, not the bootstrap handshake.
func TestHandleInfo_OmitsBufferStats(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	raw := doGet(t, h, "/info").Body.String()
	if strings.Contains(raw, "event_buffer") || strings.Contains(raw, "dropped_events") {
		t.Errorf("/info carries buffer counters, want them on /metrics only: %s", raw)
	}
}

// --- GET /metrics ---

func TestHandleMetrics_BufferStats(t *testing.T) {
	buf := events.NewBuffer(500)
	buf.Add(events.Event{Path: "/x", At: time.Now()})
	buf.Add(events.Event{Path: "/y", At: time.Now()})

	opts := defaultOpts()
	opts.Buffer = buf
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/metrics")
	if ct := w.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}

	var body map[string]any
	mustDecodeJSON(t, w, &body)

	size, _ := body["event_buffer_size"].(float64)
	cap_, _ := body["event_buffer_capacity"].(float64)

	if int(size) != 2 {
		t.Errorf("event_buffer_size = %v, want 2", size)
	}
	if int(cap_) != 500 {
		t.Errorf("event_buffer_capacity = %v, want 500", cap_)
	}
	if _, ok := body["dropped_events"]; !ok {
		t.Error("dropped_events missing from /metrics")
	}
}

// --- GET /zfs/activity ---

func TestHandleZFSActivity(t *testing.T) {
	now := time.Now().Unix()
	opts := defaultOpts()
	opts.ZFSActivity = func(pool string, lo, hi time.Time) []zfs.Activity {
		if pool != "tank" {
			return nil
		}
		return []zfs.Activity{{Pool: "tank", Kind: zfs.Scrub, At: time.Unix(now, 0)}}
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/zfs/activity?pool=tank&woken_at="+strconv.FormatInt(now, 10)+"&window_seconds=30")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var acts []map[string]any
	mustDecodeJSON(t, w, &acts)
	if len(acts) != 1 || acts[0]["kind"] != "scrub" || acts[0]["pool"] != "tank" {
		t.Errorf("got %v, want one tank scrub", acts)
	}
}

func TestHandleZFSActivity_InvalidWokenAt(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/zfs/activity?pool=tank")
	if w.Code != http.StatusBadRequest {
		t.Errorf("missing woken_at: status = %d, want 400", w.Code)
	}
}

func TestHandleZFSActivity_NilFn_ReturnsEmptyArray(t *testing.T) {
	now := time.Now().Unix()
	h := buildServer(defaultOpts()).Handler() // zfsActivityFn is nil
	w := doGet(t, h, "/zfs/activity?woken_at="+strconv.FormatInt(now, 10))
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("nil zfsActivityFn: got %s, want [] (not null)", body)
	}
}

// --- GET /zfs/txgs ---

func TestHandleZFSTxgs(t *testing.T) {
	now := time.Now().Unix()
	opts := defaultOpts()
	opts.TxgActivity = func(pool string, lo, hi time.Time) []txg.Sample {
		if pool != "tank" {
			return nil
		}
		return []txg.Sample{{Pool: "tank", Txg: 42, Ndirty: 131072, Nwritten: 262144, At: time.Unix(now, 0)}}
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/zfs/txgs?pool=tank&woken_at="+strconv.FormatInt(now, 10)+"&window_seconds=30")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var samples []map[string]any
	mustDecodeJSON(t, w, &samples)
	if len(samples) != 1 || samples[0]["pool"] != "tank" || samples[0]["ndirty"].(float64) != 131072 {
		t.Errorf("got %v, want one tank txg with ndirty 131072", samples)
	}
}

func TestHandleZFSTxgs_NilFn_ReturnsEmptyArray(t *testing.T) {
	now := time.Now().Unix()
	h := buildServer(defaultOpts()).Handler() // txgActivityFn is nil
	w := doGet(t, h, "/zfs/txgs?woken_at="+strconv.FormatInt(now, 10))
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("nil txgActivityFn: got %s, want [] (not null)", body)
	}
}

// --- GET /journal/query ---

func TestHandleJournal(t *testing.T) {
	now := time.Now().Unix()
	opts := defaultOpts()
	opts.Journal = func(lo, hi time.Time) ([]journal.Entry, error) {
		return []journal.Entry{{At: time.Unix(now, 0), Unit: "middlewared.service", Comm: "middlewared", PID: 811}}, nil
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/journal/query?woken_at="+strconv.FormatInt(now, 10)+"&window_seconds=30")
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", w.Code)
	}
	var entries []map[string]any
	mustDecodeJSON(t, w, &entries)
	if len(entries) != 1 || entries[0]["comm"] != "middlewared" {
		t.Errorf("got %v, want one middlewared entry", entries)
	}
}

func TestHandleJournal_FnError_ReturnsEmptyArray(t *testing.T) {
	now := time.Now().Unix()
	opts := defaultOpts()
	opts.Journal = func(lo, hi time.Time) ([]journal.Entry, error) {
		return nil, io.ErrUnexpectedEOF // e.g. journald not mounted into the probe
	}
	h := buildServer(opts).Handler()
	w := doGet(t, h, "/journal/query?woken_at="+strconv.FormatInt(now, 10))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (errors degrade to empty)", w.Code)
	}
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("journal fn error: got %s, want [] (not null)", body)
	}
}

func TestHandleJournal_NilFn_ReturnsEmptyArray(t *testing.T) {
	now := time.Now().Unix()
	h := buildServer(defaultOpts()).Handler() // journalFn is nil
	w := doGet(t, h, "/journal/query?woken_at="+strconv.FormatInt(now, 10))
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("nil journalFn: got %s, want [] (not null)", body)
	}
}

// A successful query that matched nothing returns a nil slice (journal.parse
// declares `var entries []Entry` and never appends). Marshalling that nil over
// the initialised empty slice emits `null`, which the web poller dereferences
// and dies on — the sensors must always encode a JSON array.
func TestHandleJournal_NilSliceNoError_ReturnsEmptyArray(t *testing.T) {
	now := time.Now().Unix()
	opts := defaultOpts()
	opts.Journal = func(lo, hi time.Time) ([]journal.Entry, error) {
		return nil, nil // matched nothing, no error
	}
	h := buildServer(opts).Handler()
	w := doGet(t, h, "/journal/query?woken_at="+strconv.FormatInt(now, 10))
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("empty journal result: got %s, want [] (not null)", body)
	}
}

func TestHandleZFSActivity_NilSlice_ReturnsEmptyArray(t *testing.T) {
	now := time.Now().Unix()
	opts := defaultOpts()
	opts.ZFSActivity = func(pool string, lo, hi time.Time) []zfs.Activity { return nil }
	h := buildServer(opts).Handler()
	w := doGet(t, h, "/zfs/activity?woken_at="+strconv.FormatInt(now, 10)+"&pool=tank")
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("empty zfs activity: got %s, want [] (not null)", body)
	}
}

func TestHandleZFSTxgs_NilSlice_ReturnsEmptyArray(t *testing.T) {
	now := time.Now().Unix()
	opts := defaultOpts()
	opts.TxgActivity = func(pool string, lo, hi time.Time) []txg.Sample { return nil }
	h := buildServer(opts).Handler()
	w := doGet(t, h, "/zfs/txgs?woken_at="+strconv.FormatInt(now, 10)+"&pool=tank")
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("empty txg samples: got %s, want [] (not null)", body)
	}
}

func TestHandleInfo_MonitoredDevices_FromAllowlist(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda", "/dev/sdb"}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/info")
	var body map[string]any
	mustDecodeJSON(t, w, &body)

	rawDevices, _ := body["monitored_devices"].([]any)
	var devices []string
	for _, d := range rawDevices {
		devices = append(devices, d.(string))
	}
	sort.Strings(devices)
	if len(devices) != 2 || devices[0] != "/dev/sda" || devices[1] != "/dev/sdb" {
		t.Errorf("monitored_devices = %v, want [/dev/sda /dev/sdb]", devices)
	}
}

func TestHandleInfo_MonitoredDevices_EmptyAllowlist(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = nil
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/info")
	var body map[string]any
	mustDecodeJSON(t, w, &body)

	rawDevices, _ := body["monitored_devices"].([]any)
	if len(rawDevices) != 0 {
		t.Errorf("no allowlist: expected empty monitored_devices, got %v", rawDevices)
	}
}

func TestHandleInfo_NilWatchPaths_ReturnsEmptyArray(t *testing.T) {
	// watch_paths must be [] not null when watchPathsFn returns nil.
	opts := defaultOpts()
	opts.WatchPaths = func() []string { return nil }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/info")
	if w.Code != http.StatusOK {
		t.Fatalf("nil watchPaths: status = %d, want 200", w.Code)
	}
	var body map[string]json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body["watch_paths"]) != "[]" {
		t.Errorf("watch_paths with nil fn: got %s, want [] (not null)", body["watch_paths"])
	}
}

// --- New / Handler construction ---

func TestNew_EmptyAllowlist_StoresNoDevices(t *testing.T) {
	s := buildServer(defaultOpts())
	if len(s.allowlist) != 0 {
		t.Errorf("empty allowlist: expected 0, got %d", len(s.allowlist))
	}
}

func TestNew_DuplicateAllowlist_DeduplicatedByMap(t *testing.T) {
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda", "/dev/sda", "/dev/sdb"}
	s := buildServer(opts)
	if len(s.allowlist) != 2 {
		t.Errorf("duplicate allowlist: expected 2 unique entries, got %d", len(s.allowlist))
	}
}

func TestHandler_RoutesRegistered(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()

	routes := []string{"/drives", "/events/query?woken_at=0&paths=/x", "/health"}
	for _, path := range routes {
		w := doGet(t, h, path)
		if w.Code == http.StatusNotFound {
			t.Errorf("route %q not registered (got 404)", path)
		}
	}
}

func TestHandler_UnknownRoute_Returns404(t *testing.T) {
	h := buildServer(defaultOpts()).Handler()
	w := doGet(t, h, "/nonexistent")
	if w.Code != http.StatusNotFound {
		t.Errorf("/nonexistent: status = %d, want 404", w.Code)
	}
}

// --- authMiddleware ---

func authGet(t *testing.T, h http.Handler, rawURL, authHeader, apiKeyHeader string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, rawURL, nil)
	if authHeader != "" {
		req.Header.Set("Authorization", authHeader)
	}
	if apiKeyHeader != "" {
		req.Header.Set("X-API-Key", apiKeyHeader)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func TestAuthMiddleware_NoAPIKey_AllowsAll(t *testing.T) {
	// apiKey="" → no auth enforced on any endpoint.
	s := buildServer(defaultOpts())
	h := s.authMiddleware(s.Handler())
	w := authGet(t, h, "/drives", "", "")
	if w.Code != http.StatusOK {
		t.Errorf("no key configured: expected 200, got %d", w.Code)
	}
}

func TestAuthMiddleware_ValidBearerToken_Allowed(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "secret123"
	s := buildServer(opts)
	h := s.authMiddleware(s.Handler())
	w := authGet(t, h, "/drives", "Bearer secret123", "")
	if w.Code != http.StatusOK {
		t.Errorf("valid bearer: expected 200, got %d", w.Code)
	}
}

func TestAuthMiddleware_ValidXAPIKey_Allowed(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "secret123"
	s := buildServer(opts)
	h := s.authMiddleware(s.Handler())
	w := authGet(t, h, "/drives", "", "secret123")
	if w.Code != http.StatusOK {
		t.Errorf("valid X-API-Key: expected 200, got %d", w.Code)
	}
}

func TestAuthMiddleware_WrongBearerToken_Returns401(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "secret123"
	s := buildServer(opts)
	h := s.authMiddleware(s.Handler())
	w := authGet(t, h, "/drives", "Bearer wrongkey", "")
	if w.Code != http.StatusUnauthorized {
		t.Errorf("wrong bearer: expected 401, got %d", w.Code)
	}
}

func TestAuthMiddleware_NoToken_Returns401(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "secret123"
	s := buildServer(opts)
	h := s.authMiddleware(s.Handler())
	w := authGet(t, h, "/drives", "", "")
	if w.Code != http.StatusUnauthorized {
		t.Errorf("no token: expected 401, got %d", w.Code)
	}
}

func TestAuthMiddleware_HealthExempt_NoToken(t *testing.T) {
	// /health must return 200 even without credentials.
	opts := defaultOpts()
	opts.APIKey = "secret123"
	s := buildServer(opts)
	h := s.authMiddleware(s.Handler())
	w := authGet(t, h, "/health", "", "")
	if w.Code != http.StatusOK {
		t.Errorf("health exempt: expected 200, got %d", w.Code)
	}
}

func TestAuthMiddleware_EventsQuery_RequiresToken(t *testing.T) {
	opts := defaultOpts()
	opts.APIKey = "secret123"
	s := buildServer(opts)
	h := s.authMiddleware(s.Handler())
	w := authGet(t, h, eventsQueryURL(1000000, 30, "/data"), "", "")
	if w.Code != http.StatusUnauthorized {
		t.Errorf("/events/query without token: expected 401, got %d", w.Code)
	}
}

// --- isRotationalSys ---

// makeFakeSysBlock creates a fake /sys/block tree under a temp dir.
// drives maps device name (e.g. "sda") to rotational value ("0" or "1").
func makeFakeSysBlock(t *testing.T, drives map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for name, rota := range drives {
		dir := filepath.Join(root, name, "queue")
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "rotational"), []byte(rota+"\n"), 0644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestIsRotationalSys_HDD_ReturnsTrue(t *testing.T) {
	root := makeFakeSysBlock(t, map[string]string{"sda": "1"})
	if !isRotationalSys("/dev/sda", root) {
		t.Error("sda rotational=1: expected true")
	}
}

func TestIsRotationalSys_SSD_ReturnsFalse(t *testing.T) {
	root := makeFakeSysBlock(t, map[string]string{"sdb": "0"})
	if isRotationalSys("/dev/sdb", root) {
		t.Error("sdb rotational=0: expected false")
	}
}

func TestIsRotationalSys_FileNotFound_ReturnsTrueFailOpen(t *testing.T) {
	// No entry at all — unreadable device → assume HDD.
	root := t.TempDir()
	if !isRotationalSys("/dev/sdc", root) {
		t.Error("missing rotational file: expected true (fail-open)")
	}
}

func TestIsRotationalSys_SysBlockMissing_ReturnsTrueFailOpen(t *testing.T) {
	if !isRotationalSys("/dev/sda", "/nonexistent/sys/block") {
		t.Error("missing sysBlock dir: expected true (fail-open)")
	}
}

func TestIsRotationalSys_TrailingNewline_Handled(t *testing.T) {
	// Kernel always writes "1\n" or "0\n"; TrimSpace must handle it.
	root := makeFakeSysBlock(t, map[string]string{"sda": "1"})
	if !isRotationalSys("/dev/sda", root) {
		t.Error("rotational=1\\n: expected true")
	}
	root2 := makeFakeSysBlock(t, map[string]string{"sdb": "0"})
	if isRotationalSys("/dev/sdb", root2) {
		t.Error("rotational=0\\n: expected false")
	}
}

func TestIsRotationalSys_UsesBasenameOnly(t *testing.T) {
	// Full device path /dev/sda → basename sda used for lookup.
	root := makeFakeSysBlock(t, map[string]string{"sda": "1"})
	if !isRotationalSys("/dev/sda", root) {
		t.Error("full path /dev/sda: expected true")
	}
}

// --- handleDrives rotational filtering ---

func TestHandleDrives_RotationalFiltering_ExcludesSSD(t *testing.T) {
	// Without allowlist, pool devices are filtered through rotationalFn.
	opts := defaultOpts()
	opts.Pools = func() map[string]string {
		return map[string]string{
			"/dev/sda": "tank", // HDD
			"/dev/sdb": "tank", // SSD
		}
	}
	opts.Rotational = func(dev string) bool {
		return dev == "/dev/sda" // only sda is rotational
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)

	if len(driveList) != 1 {
		t.Fatalf("expected 1 HDD drive, got %d: %v", len(driveList), driveList)
	}
	if driveList[0].Device != "/dev/sda" {
		t.Errorf("wrong device returned: %q, want /dev/sda", driveList[0].Device)
	}
}

func TestHandleDrives_RotationalFiltering_AllSSD_ReturnsEmpty(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = func() map[string]string {
		return map[string]string{"/dev/sda": "flashpool"}
	}
	opts.Rotational = func(string) bool { return false }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)

	if len(driveList) != 0 {
		t.Errorf("all-SSD pool: expected empty, got %v", driveList)
	}
}

func TestHandleDrives_RotationalFiltering_AllHDD_AllReturned(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = func() map[string]string {
		return map[string]string{
			"/dev/sda": "tank",
			"/dev/sdb": "tank",
			"/dev/sdc": "backup",
		}
	}
	opts.Rotational = func(string) bool { return true }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)

	if len(driveList) != 3 {
		t.Errorf("all-HDD pool: expected 3, got %d: %v", len(driveList), driveList)
	}
}

func TestHandleDrives_AllowlistBypassesRotationalCheck(t *testing.T) {
	// Allowlist takes precedence: rotationalFn is never called for allowlist devices.
	called := false
	opts := defaultOpts()
	opts.Allowlist = []string{"/dev/sda"}
	opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "tank"} }
	opts.Rotational = func(string) bool {
		called = true
		return false // would exclude if called
	}
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var driveList []Drive
	mustDecodeJSON(t, w, &driveList)

	if called {
		t.Error("rotationalFn should not be called when allowlist is set")
	}
	if len(driveList) != 1 {
		t.Errorf("allowlist bypass: expected 1 drive, got %d", len(driveList))
	}
}
