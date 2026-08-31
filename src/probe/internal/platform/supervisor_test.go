package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	truenas "github.com/truenas/api-client-go"
)

type fakeConn struct {
	mu        sync.Mutex
	call      func(ctx context.Context, method string, params ...any) (json.RawMessage, error)
	ping      func(ctx context.Context) (string, error)
	login     func(username, key string, opts *truenas.APIKeyOptions) error
	subscribe func(name string) error

	subs      []string
	loginOpts *truenas.APIKeyOptions
	closed    bool
}

func (f *fakeConn) CallRawContext(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
	f.mu.Lock()
	fn := f.call
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx, method, params...)
	}
	if method == "core.get_methods" {
		return json.RawMessage(`{}`), nil
	}
	return json.RawMessage(`null`), nil
}

func (f *fakeConn) PingContext(ctx context.Context) (string, error) {
	f.mu.Lock()
	fn := f.ping
	f.mu.Unlock()
	if fn != nil {
		return fn(ctx)
	}
	return "pong", nil
}

func (f *fakeConn) LoginWithAPIKey(username, key string, opts *truenas.APIKeyOptions) error {
	f.mu.Lock()
	f.loginOpts = opts
	fn := f.login
	f.mu.Unlock()
	if fn != nil {
		return fn(username, key, opts)
	}
	return nil
}

func (f *fakeConn) Subscribe(name string, cb truenas.EventCallback, opts *truenas.SubscribeOptions) (*truenas.Subscription, error) {
	f.mu.Lock()
	f.subs = append(f.subs, name)
	fn := f.subscribe
	f.mu.Unlock()
	if fn != nil {
		if err := fn(name); err != nil {
			return nil, err
		}
	}
	return &truenas.Subscription{ID: name}, nil
}

func (f *fakeConn) Close() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closed = true
	return nil
}

func (f *fakeConn) subscribed() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.subs...)
}

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelError}))
}

func configuredTestConfig() Config {
	return Config{
		Host:          "mynas.example",
		Username:      "spinwatch",
		Key:           Secret("1-abcdef"),
		TLSSkipVerify: true,
		Mechanism:     MechAuto,
	}
}

func newTestSupervisor(t *testing.T, cfg Config, dial DialFunc) *Supervisor {
	t.Helper()
	return New(Options{
		Config:       cfg,
		Log:          quietLogger(),
		Dial:         dial,
		PingInterval: 5 * time.Millisecond,
		MinBackoff:   time.Millisecond,
		MaxBackoff:   5 * time.Millisecond,
	})
}

func assertIs(t *testing.T, got, want error) {
	t.Helper()
	if !errors.Is(got, want) {
		t.Fatalf("got %v, want errors.Is(..., %v)", got, want)
	}
}

// waitFor polls until cond holds, so a test never depends on how many
// reconnect cycles the supervisor needed to get there.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

func runSupervisor(t *testing.T, s *Supervisor) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		if err := s.Run(ctx); err != nil {
			t.Errorf("Run returned %v; a supervisor that gives up is a bug", err)
		}
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
}

func TestSupervisorConnectsAndReportsStatus(t *testing.T) {
	conn := &fakeConn{
		call: func(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
			if method == "core.get_methods" {
				return json.RawMessage(`{"disk.query":{},"app.query":{}}`), nil
			}
			return json.RawMessage(`[]`), nil
		},
	}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return conn, nil
	})
	runSupervisor(t, s)

	waitFor(t, "connected", func() bool { return s.Status().State == StateConnected })

	got := s.Status()
	if got.URI != "wss://mynas.example/api/current" {
		t.Errorf("URI = %q", got.URI)
	}
	if !got.KeyConfigured {
		t.Error("KeyConfigured = false")
	}
	if got.LastConnected == nil {
		t.Error("LastConnected not stamped")
	}
	if got.Capabilities["disk.query"] != CapAvailable {
		t.Errorf("disk.query = %q, want available", got.Capabilities["disk.query"])
	}
	if got.Capabilities["zfs.resource.query"] != CapUnavailable {
		t.Errorf("zfs.resource.query = %q, want unavailable", got.Capabilities["zfs.resource.query"])
	}
}

// A server that answers auth.mechanism_choices without SCRAM — every release in
// the current support window — must authenticate with PLAIN rather than fail.
func TestNegotiateFallsBackToPlain(t *testing.T) {
	for _, tc := range []struct {
		name    string
		choices json.RawMessage
		err     error
		want    Mechanism
	}{
		{"scram offered", json.RawMessage(`["PLAIN","SCRAM"]`), nil, MechSCRAM},
		{"scram absent", json.RawMessage(`["PLAIN"]`), nil, MechPlain},
		{"method missing", nil, &truenas.ClientError{Reason: "Method does not exist", Errno: truenas.ENoMethod}, MechPlain},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conn := &fakeConn{call: func(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
				if method == "auth.mechanism_choices" {
					return tc.choices, tc.err
				}
				return json.RawMessage(`{}`), nil
			}}
			s := newTestSupervisor(t, configuredTestConfig(), nil)
			got, err := s.negotiate(context.Background(), conn, configuredTestConfig())
			if err != nil {
				t.Fatalf("negotiate: %v", err)
			}
			if got != tc.want {
				t.Errorf("mechanism = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestNegotiateHonoursAPinnedMechanism(t *testing.T) {
	conn := &fakeConn{call: func(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
		t.Errorf("pinned mechanism must not consult the server, but called %s", method)
		return nil, nil
	}}
	cfg := configuredTestConfig()
	cfg.Mechanism = MechSCRAM
	s := newTestSupervisor(t, cfg, nil)
	got, err := s.negotiate(context.Background(), conn, cfg)
	if err != nil || got != MechSCRAM {
		t.Fatalf("negotiate = %q, %v", got, err)
	}
}

// Channel binding hashes the server's certificate, so a ws:// endpoint has to
// authenticate without it or SCRAM cannot complete at all.
func TestSCRAMDisablesChannelBindingWithoutTLS(t *testing.T) {
	for _, tc := range []struct {
		host        string
		wantDisable bool
	}{
		{"wss://mynas.example/api/current", false},
		{"ws://mynas.example/api/current", true},
	} {
		conn := &fakeConn{}
		cfg := configuredTestConfig()
		cfg.Host = tc.host
		cfg.Mechanism = MechSCRAM
		s := newTestSupervisor(t, cfg, nil)
		if err := s.login(conn, cfg, MechSCRAM); err != nil {
			t.Fatalf("login: %v", err)
		}
		if conn.loginOpts.DisableChannelBinding != tc.wantDisable {
			t.Errorf("%s: DisableChannelBinding = %v, want %v",
				tc.host, conn.loginOpts.DisableChannelBinding, tc.wantDisable)
		}
	}
}

func TestRejectedCredentialIsUnauthenticatedNotUnreachable(t *testing.T) {
	conn := &fakeConn{login: func(string, string, *truenas.APIKeyOptions) error {
		return errors.New("Invalid API key")
	}}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return conn, nil
	})
	runSupervisor(t, s)

	waitFor(t, "unauthenticated", func() bool { return s.Status().State == StateUnauthenticated })

	// The remedy is a new key (#243), so a caller must be able to tell this
	// apart from a NAS that is merely rebooting.
	assertIs(t, s.Call(context.Background(), "disk.query", nil), ErrAuth)
}

func TestUnreachableServerIsRetried(t *testing.T) {
	var attempts int
	var mu sync.Mutex
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		mu.Lock()
		attempts++
		mu.Unlock()
		return nil, errors.New("dial tcp: connection refused")
	})
	runSupervisor(t, s)

	waitFor(t, "several dial attempts", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return attempts >= 3
	})
	if got := s.Status().State; got != StateUnreachable && got != StateConnecting {
		t.Errorf("state = %q, want unreachable", got)
	}
	assertIs(t, s.Call(context.Background(), "disk.query", nil), ErrUnreachable)
}

// middlewared restarts on every system update, so the supervisor must rebuild
// the connection — and re-seed and re-subscribe on it — without being asked.
func TestSupervisorReconnectsAndRestoresSubscriptions(t *testing.T) {
	var mu sync.Mutex
	var dials int
	var conns []*fakeConn

	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		mu.Lock()
		defer mu.Unlock()
		dials++
		first := dials == 1
		c := &fakeConn{}
		if first {
			// The first connection dies on its first health check.
			c.ping = func(context.Context) (string, error) {
				return "", &truenas.ClientError{Reason: "WebSocket connection closed", Errno: errnoECONNABORTED}
			}
		}
		conns = append(conns, c)
		return c, nil
	})

	var seeds int
	if err := s.Subscribe(context.Background(), "core.get_jobs", func(context.Context) error {
		mu.Lock()
		seeds++
		mu.Unlock()
		return nil
	}, nil); err != nil {
		t.Fatalf("Subscribe: %v", err)
	}

	runSupervisor(t, s)

	waitFor(t, "a second connection", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return dials >= 2
	})
	waitFor(t, "the subscription to be restored", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(conns) >= 2 && len(conns[1].subscribed()) > 0
	})

	mu.Lock()
	defer mu.Unlock()
	if !conns[0].closed {
		t.Error("the dead connection was never closed")
	}
	// A subscription only carries what happens next, so a reconnect that skips
	// the seed silently loses everything that spanned the gap.
	if seeds < 2 {
		t.Errorf("seed ran %d times across %d connections; it must run before every subscribe", seeds, dials)
	}
}

// The wake path must never wait on middlewared. With no connection, Call fails
// in the time it takes to take a mutex.
func TestCallNeverBlocksWaitingForAConnection(t *testing.T) {
	s := newTestSupervisor(t, configuredTestConfig(), func(ctx context.Context, _ string, _ *truenas.Options) (Conn, error) {
		<-ctx.Done() // a middlewared that never answers
		return nil, ctx.Err()
	})
	runSupervisor(t, s)

	done := make(chan error, 1)
	go func() { done <- s.Call(context.Background(), "disk.query", nil) }()
	select {
	case err := <-done:
		assertIs(t, err, ErrUnreachable)
	case <-time.After(time.Second):
		t.Fatal("Call blocked on a connection that was still being established")
	}
}

func TestCallWithoutCredentialIsNotConfigured(t *testing.T) {
	s := newTestSupervisor(t, Config{}, nil)
	assertIs(t, s.Call(context.Background(), "disk.query", nil), ErrNotConfigured)
	if got := s.Status().State; got != StateDisabled {
		t.Errorf("state = %q, want disabled", got)
	}
}

func TestCallDecodesResultAndRecordsAvailability(t *testing.T) {
	conn := &fakeConn{call: func(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
		switch method {
		case "core.get_methods":
			return json.RawMessage(`{}`), nil
		case "disk.query":
			return json.RawMessage(`[{"name":"sda"}]`), nil
		case "auth.mechanism_choices":
			return json.RawMessage(`["PLAIN"]`), nil
		}
		return nil, fmt.Errorf("unexpected %s", method)
	}}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return conn, nil
	})
	runSupervisor(t, s)
	waitFor(t, "connected", func() bool { return s.Status().State == StateConnected })

	var disks []struct {
		Name string `json:"name"`
	}
	if err := s.Call(context.Background(), "disk.query", &disks); err != nil {
		t.Fatalf("Call: %v", err)
	}
	if len(disks) != 1 || disks[0].Name != "sda" {
		t.Fatalf("disks = %+v", disks)
	}
	// A successful call is evidence, and it must override the "unavailable"
	// that an unenumerable server left behind.
	if got := s.Capability("disk.query"); got != CapAvailable {
		t.Errorf("capability = %q, want available", got)
	}
}

// #233 forbids branching on a release string: a method that does not exist has
// to arrive as its own sentinel, and be remembered.
func TestMissingMethodIsUnsupportedAndRecorded(t *testing.T) {
	conn := &fakeConn{call: func(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
		if method == "zfs.resource.query" {
			return nil, &truenas.ClientError{Reason: "Method does not exist", Errno: truenas.ENoMethod}
		}
		return json.RawMessage(`{}`), nil
	}}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return conn, nil
	})
	runSupervisor(t, s)
	waitFor(t, "connected", func() bool { return s.Status().State == StateConnected })

	err := s.Call(context.Background(), "zfs.resource.query", nil)
	assertIs(t, err, ErrUnsupported)
	if errors.Is(err, ErrUnreachable) {
		t.Error("a missing method must not read as an unreachable server")
	}
	if got := s.Capability("zfs.resource.query"); got != CapUnavailable {
		t.Errorf("capability = %q, want unavailable", got)
	}
}

// A key entered in core's setup page has to apply without restarting the probe.
func TestSetCredentialReconnectsWithTheNewKey(t *testing.T) {
	var mu sync.Mutex
	var users []string
	s := newTestSupervisor(t, Config{}, func(context.Context, string, *truenas.Options) (Conn, error) {
		return &fakeConn{login: func(username, key string, _ *truenas.APIKeyOptions) error {
			mu.Lock()
			users = append(users, username)
			mu.Unlock()
			return nil
		}}, nil
	})
	runSupervisor(t, s)

	if got := s.Status().State; got != StateDisabled {
		t.Fatalf("state = %q before a credential, want disabled", got)
	}
	if err := s.SetCredential(configuredTestConfig()); err != nil {
		t.Fatalf("SetCredential: %v", err)
	}
	waitFor(t, "connected on the new credential", func() bool { return s.Status().State == StateConnected })

	mu.Lock()
	defer mu.Unlock()
	if len(users) == 0 || users[0] != "spinwatch" {
		t.Errorf("logins = %v", users)
	}
}

func TestSetCredentialRejectsAPartialConfig(t *testing.T) {
	s := newTestSupervisor(t, Config{}, nil)
	err := s.SetCredential(Config{Host: "mynas.example"})
	assertIs(t, err, ErrNotConfigured)
	if !strings.Contains(err.Error(), "PLATFORM_API_USER") {
		t.Errorf("error must name the missing field, got %v", err)
	}
	// An entirely empty config is how a credential is cleared, not an error.
	if err := s.SetCredential(Config{}); err != nil {
		t.Errorf("clearing the credential: %v", err)
	}
}

func TestBackoffGrowsThenCapsAndAuthGoesStraightToTheCap(t *testing.T) {
	s := New(Options{Log: quietLogger(), MinBackoff: time.Second, MaxBackoff: 8 * time.Second})

	var got []time.Duration
	for range 5 {
		got = append(got, s.recordFailure(configuredTestConfig(), ErrUnreachable))
	}
	want := []time.Duration{1, 2, 4, 8, 8}
	for i, d := range got {
		if d != want[i]*time.Second {
			t.Errorf("attempt %d: backoff %v, want %v", i+1, d, want[i]*time.Second)
		}
	}

	// A rejected key is not fixed by retrying; SetCredential is what ends it.
	if d := s.recordFailure(configuredTestConfig(), fmt.Errorf("%w: Invalid API key", ErrAuth)); d != 8*time.Second {
		t.Errorf("auth backoff = %v, want the cap", d)
	}
}
