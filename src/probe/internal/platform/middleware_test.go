package platform

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// A stand-in middlewared, spoken to over a real websocket by the real upstream
// client. Everything under internal/ otherwise stops at the Conn interface;
// this is the only place the halves are proven to fit — the JSON-RPC handshake,
// the API-key login, capability detection, and a reconnect after the server
// drops the socket the way a system update does.
type fakeMiddleware struct {
	mechanisms []string
	methods    []string
	rejectKey  bool

	mu       sync.Mutex
	sessions int
	seenKeys []string
	drop     chan struct{}
}

func newFakeMiddleware() *fakeMiddleware {
	return &fakeMiddleware{
		mechanisms: []string{"PLAIN"},
		methods:    []string{"core.ping", "core.get_jobs", "disk.query", "app.query"},
		drop:       make(chan struct{}),
	}
}

var upgrader = websocket.Upgrader{}

func (f *fakeMiddleware) serve(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/api/current" {
		http.NotFound(w, r)
		return
	}
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()

	f.mu.Lock()
	f.sessions++
	drop := f.drop
	f.mu.Unlock()

	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-drop:
			conn.Close()
		case <-done:
		}
	}()

	for {
		_, data, err := conn.ReadMessage()
		if err != nil {
			return
		}
		var req struct {
			ID     string          `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(data, &req); err != nil {
			return
		}
		result, ok := f.dispatch(req.Method, req.Params)
		var reply any
		if ok {
			reply = map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": result}
		} else {
			reply = map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{
				"code": -32601, "message": "Method does not exist",
			}}
		}
		if err := conn.WriteJSON(reply); err != nil {
			return
		}
	}
}

func (f *fakeMiddleware) dispatch(method string, params json.RawMessage) (any, bool) {
	switch method {
	case "core.set_options":
		return map[string]any{"legacy_jobs": false}, true
	case "auth.mechanism_choices":
		return f.mechanisms, true
	case "auth.login_ex":
		var args []struct {
			Mechanism string `json:"mechanism"`
			APIKey    string `json:"api_key"`
		}
		if err := json.Unmarshal(params, &args); err == nil && len(args) == 1 {
			f.mu.Lock()
			f.seenKeys = append(f.seenKeys, args[0].APIKey)
			f.mu.Unlock()
		}
		if f.rejectKey {
			return map[string]any{"response_type": "AUTH_ERR"}, true
		}
		return map[string]any{"response_type": "SUCCESS"}, true
	case "core.get_methods":
		out := map[string]any{}
		for _, m := range f.methods {
			out[m] = map[string]any{}
		}
		return out, true
	case "core.ping":
		return "pong", true
	case "core.subscribe":
		return "sub-1", true
	case "disk.query":
		return []map[string]any{{"name": "sda", "pool": "pool2"}}, true
	}
	return nil, false
}

func (f *fakeMiddleware) sessionCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sessions
}

func (f *fakeMiddleware) dropConnections() {
	f.mu.Lock()
	close(f.drop)
	f.drop = make(chan struct{})
	f.mu.Unlock()
}

func startFakeMiddleware(t *testing.T) (*fakeMiddleware, Config) {
	t.Helper()
	fake := newFakeMiddleware()
	srv := httptest.NewServer(http.HandlerFunc(fake.serve))
	t.Cleanup(srv.Close)
	return fake, Config{
		Host:     "ws://" + strings.TrimPrefix(srv.URL, "http://") + "/api/current",
		Username: "spinwatch",
		Key:      Secret(fakeKey),
		// The server is plain ws://, so SCRAM here could not bind to a
		// certificate; auto lands on PLAIN, which is also what the whole
		// current support window offers.
		Mechanism: MechAuto,
	}
}

func TestAgainstFakeMiddleware(t *testing.T) {
	_, cfg := startFakeMiddleware(t)
	s := New(Options{
		Config:       cfg,
		Log:          quietLogger(),
		PingInterval: 10 * time.Millisecond,
		MinBackoff:   time.Millisecond,
		MaxBackoff:   10 * time.Millisecond,
	})
	runSupervisor(t, s)

	waitFor(t, "connected", func() bool { return s.Status().State == StateConnected })

	got := s.Status()
	if got.Mechanism != MechPlain {
		t.Errorf("mechanism = %q, want plain", got.Mechanism)
	}
	if got.Capabilities["disk.query"] != CapAvailable {
		t.Errorf("disk.query = %q", got.Capabilities["disk.query"])
	}
	// Not in this server's method list, which is how a 25.04 NAS reports it.
	if got.Capabilities["zfs.resource.query"] != CapUnavailable {
		t.Errorf("zfs.resource.query = %q", got.Capabilities["zfs.resource.query"])
	}

	var disks []struct {
		Name string `json:"name"`
		Pool string `json:"pool"`
	}
	if err := s.Call(context.Background(), "disk.query", &disks); err != nil {
		t.Fatalf("disk.query: %v", err)
	}
	if len(disks) != 1 || disks[0].Name != "sda" || disks[0].Pool != "pool2" {
		t.Fatalf("disks = %+v", disks)
	}
}

// middlewared restarts on every system update. The supervisor has to notice,
// redial and be usable again with nothing else prompting it.
func TestReconnectsAfterTheServerDropsTheSocket(t *testing.T) {
	fake, cfg := startFakeMiddleware(t)
	s := New(Options{
		Config:       cfg,
		Log:          quietLogger(),
		PingInterval: 10 * time.Millisecond,
		MinBackoff:   time.Millisecond,
		MaxBackoff:   10 * time.Millisecond,
	})
	runSupervisor(t, s)
	waitFor(t, "connected", func() bool { return s.Status().State == StateConnected })

	fake.dropConnections()

	waitFor(t, "a second session", func() bool { return fake.sessionCount() >= 2 })
	waitFor(t, "reconnected", func() bool { return s.Status().State == StateConnected })

	if err := s.Call(context.Background(), "disk.query", nil); err != nil {
		t.Fatalf("call after reconnect: %v", err)
	}
}

func TestRejectedKeyAgainstFakeMiddleware(t *testing.T) {
	fake, cfg := startFakeMiddleware(t)
	fake.rejectKey = true
	s := New(Options{
		Config:       cfg,
		Log:          quietLogger(),
		PingInterval: 10 * time.Millisecond,
		MinBackoff:   time.Millisecond,
		MaxBackoff:   10 * time.Millisecond,
	})
	runSupervisor(t, s)

	waitFor(t, "unauthenticated", func() bool { return s.Status().State == StateUnauthenticated })
	assertIs(t, s.Call(context.Background(), "disk.query", nil), ErrAuth)
}

// PLAIN sends the key as an auth.login_ex field; SCRAM proves possession
// without transmitting it. Pinned here so that if the client ever changes which
// one it does, the docs describing the difference fail with it.
func TestPlainAuthSendsTheKeyAndSCRAMIsPreferredWhenOffered(t *testing.T) {
	fake, cfg := startFakeMiddleware(t)
	s := New(Options{Config: cfg, Log: quietLogger(), PingInterval: 10 * time.Millisecond, MinBackoff: time.Millisecond, MaxBackoff: 10 * time.Millisecond})
	runSupervisor(t, s)
	waitFor(t, "connected", func() bool { return s.Status().State == StateConnected })

	fake.mu.Lock()
	sawKey := len(fake.seenKeys) > 0 && fake.seenKeys[0] == fakeKey
	fake.mu.Unlock()
	if !sawKey {
		t.Error("PLAIN authentication should have sent the raw key inside the TLS session")
	}

	// The same server advertising SCRAM must be taken up on it.
	fake2, cfg2 := startFakeMiddleware(t)
	fake2.mechanisms = []string{"PLAIN", "SCRAM"}
	s2 := newTestSupervisor(t, cfg2, nil)
	conn, err := Dial(context.Background(), cfg2.URI(), nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	mech, err := s2.negotiate(context.Background(), conn, cfg2)
	if err != nil {
		t.Fatalf("negotiate: %v", err)
	}
	if mech != MechSCRAM {
		t.Errorf("mechanism = %q, want scram when the server offers it", mech)
	}
}
