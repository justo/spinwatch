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

// anyTarget stands in for LocalTarget: these tests dial fakes, never a NAS.
func anyTarget(_ context.Context, uri string, _ bool) ([]string, error) { return []string{uri}, nil }

func newTestSupervisor(t *testing.T, cfg Config, dial DialFunc) *Supervisor {
	t.Helper()
	return New(Options{
		Config:       cfg,
		Log:          quietLogger(),
		Dial:         dial,
		Target:       anyTarget,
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

// waitFor keeps tests independent of how many reconnect cycles it took.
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

// A ws:// endpoint has no certificate to bind to.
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
		if err := s.login(context.Background(), conn, cfg, MechSCRAM); err != nil {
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
	// Skipping the seed loses everything that spanned the gap.
	if seeds < 2 {
		t.Errorf("seed ran %d times across %d connections; it must run before every subscribe", seeds, dials)
	}
}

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
	// A successful call must override an earlier "unavailable".
	if got := s.Capability("disk.query"); got != CapAvailable {
		t.Errorf("capability = %q, want available", got)
	}
}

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
	// An empty config clears the credential; that is not an error.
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

	if d := s.recordFailure(configuredTestConfig(), fmt.Errorf("%w: Invalid API key", ErrAuth)); d != 8*time.Second {
		t.Errorf("auth backoff = %v, want the cap", d)
	}
}

// An install that has never configured the platform reports disabled with no
// error. infra/docker-compose.yml leaves all three vars empty to land here;
// defaulting any one of them makes Validate report the others as missing.
func TestUnconfiguredInstallReportsNoError(t *testing.T) {
	cfg := FromEnv(func(string) string { return "" })
	dialed := false
	s := newTestSupervisor(t, cfg, func(context.Context, string, *truenas.Options) (Conn, error) {
		dialed = true
		return &fakeConn{}, nil
	})
	runSupervisor(t, s)

	waitFor(t, "the disabled state", func() bool { return s.Status().State == StateDisabled })
	got := s.Status()
	if got.LastError != "" {
		t.Errorf("last_error = %q; an unconfigured install is not a misconfiguration", got.LastError)
	}
	if got.URI != "" || got.KeyConfigured {
		t.Errorf("status = %+v", got)
	}
	if dialed {
		t.Error("dialled with no credential")
	}
}

// A rejected key leaves StateUnauthenticated, which beginAttempt preserves on
// purpose. A replacement credential has to clear it, or Call keeps reporting
// ErrAuth for a key that was never tried.
func TestSetCredentialClearsAStaleAuthFailure(t *testing.T) {
	var mu sync.Mutex
	reject := true
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return &fakeConn{login: func(string, string, *truenas.APIKeyOptions) error {
			mu.Lock()
			defer mu.Unlock()
			if reject {
				return errors.New("Invalid API key")
			}
			return nil
		}}, nil
	})
	runSupervisor(t, s)
	waitFor(t, "unauthenticated", func() bool { return s.Status().State == StateUnauthenticated })

	mu.Lock()
	reject = false
	mu.Unlock()
	good := configuredTestConfig()
	good.Key = Secret("2-adifferentkey")
	if err := s.SetCredential(good); err != nil {
		t.Fatal(err)
	}

	if got := s.Status().State; got == StateUnauthenticated {
		t.Errorf("state = %q after a new credential", got)
	}
	if err := s.Call(context.Background(), "disk.query", nil); errors.Is(err, ErrAuth) {
		t.Errorf("Call = %v; the new key has not been rejected", err)
	}
	waitFor(t, "connected on the new key", func() bool { return s.Status().State == StateConnected })
}

// Subscribing while a reconnect is activating the same collection must not
// double the callbacks or run the seed twice on one connection.
func TestSubscribeDoesNotDoubleActivate(t *testing.T) {
	var mu sync.Mutex
	var seeds int
	conn := &fakeConn{}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return conn, nil
	})
	runSupervisor(t, s)
	waitFor(t, "connected", func() bool { return s.Status().State == StateConnected })

	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.activateSubscriptions(context.Background())
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		s.Subscribe(context.Background(), "core.get_jobs", func(context.Context) error { //nolint:errcheck
			mu.Lock()
			seeds++
			mu.Unlock()
			return nil
		}, nil)
	}()
	wg.Wait()

	mu.Lock()
	defer mu.Unlock()
	if n := len(conn.subscribed()); n != 1 {
		t.Errorf("core.get_jobs subscribed %d times on one connection, want 1", n)
	}
	if seeds != 1 {
		t.Errorf("seed ran %d times on one connection, want 1", seeds)
	}
}

// A subscription only carries what happens next, so the subscribe has to be in
// place before the snapshot is taken.
func TestSubscribeHappensBeforeSeed(t *testing.T) {
	var order []string
	var mu sync.Mutex
	note := func(what string) { mu.Lock(); order = append(order, what); mu.Unlock() }

	conn := &fakeConn{subscribe: func(string) error { note("subscribe"); return nil }}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return conn, nil
	})
	if err := s.Subscribe(context.Background(), "core.get_jobs", func(context.Context) error {
		note("seed")
		return nil
	}, nil); err != nil {
		t.Fatal(err)
	}
	runSupervisor(t, s)
	waitFor(t, "both steps", func() bool { mu.Lock(); defer mu.Unlock(); return len(order) == 2 })

	mu.Lock()
	defer mu.Unlock()
	if order[0] != "subscribe" || order[1] != "seed" {
		t.Errorf("order = %v, want subscribe then seed", order)
	}
}

// Each connect stage gets its own budget, so a slow login cannot leave
// capability detection with a spent context and get a good connection dropped.
func TestConnectStagesHaveSeparateBudgets(t *testing.T) {
	var capCtxErr error
	conn := &fakeConn{
		login: func(string, string, *truenas.APIKeyOptions) error {
			time.Sleep(30 * time.Millisecond)
			return nil
		},
		call: func(ctx context.Context, method string, _ ...any) (json.RawMessage, error) {
			if method == "core.get_methods" {
				capCtxErr = ctx.Err()
			}
			return json.RawMessage(`{}`), nil
		},
	}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return conn, nil
	})
	if _, _, _, err := s.connect(context.Background(), configuredTestConfig()); err != nil {
		t.Fatalf("connect: %v", err)
	}
	if capCtxErr != nil {
		t.Errorf("capability detection ran on a spent context: %v", capCtxErr)
	}
}

func (f *fakeConn) closedNow() bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.closed
}

// #616 B1: a call failing on a connection Run has already dropped must not kick
// the next, healthy one.
func TestStaleCallFailureDoesNotDropTheNextConnection(t *testing.T) {
	var mu sync.Mutex
	var dials int
	started := make(chan struct{})
	callDone := make(chan struct{})
	aborted := &truenas.ClientError{Reason: "WebSocket connection closed", Errno: errnoECONNABORTED}

	var first *fakeConn
	first = &fakeConn{
		call: func(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
			if method != "disk.query" {
				return json.RawMessage(`null`), nil
			}
			close(started)
			for !first.closedNow() {
				time.Sleep(time.Millisecond)
			}
			return nil, aborted
		},
		ping: func(context.Context) (string, error) {
			<-started
			return "", aborted
		},
	}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		mu.Lock()
		dials++
		n := dials
		mu.Unlock()
		if n == 1 {
			return first, nil
		}
		<-callDone
		return &fakeConn{}, nil
	})
	runSupervisor(t, s)
	waitFor(t, "the first connection", func() bool { return s.current() == first })

	go func() {
		defer close(callDone)
		_ = s.Call(context.Background(), "disk.query", nil)
	}()
	waitFor(t, "the second connection", func() bool {
		c := s.current()
		return c != nil && c != first
	})
	time.Sleep(20 * s.pingInterval)

	mu.Lock()
	defer mu.Unlock()
	if dials != 2 {
		t.Errorf("dialled %d times; the stale failure tore down the healthy connection", dials)
	}
}

// #616 B3: a seed that fails after a successful subscribe is retried on the
// same connection, without subscribing twice.
func TestFailedSeedIsRetriedOnTheSameConnection(t *testing.T) {
	var mu sync.Mutex
	var dials, seeds int
	conn := &fakeConn{}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		mu.Lock()
		dials++
		mu.Unlock()
		return conn, nil
	})
	if err := s.Subscribe(context.Background(), "core.get_jobs", func(context.Context) error {
		mu.Lock()
		defer mu.Unlock()
		seeds++
		if seeds == 1 {
			return errors.New("timeout")
		}
		return nil
	}, nil); err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	runSupervisor(t, s)

	waitFor(t, "the seed to be retried", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return seeds >= 2
	})
	time.Sleep(10 * s.pingInterval)

	mu.Lock()
	defer mu.Unlock()
	if dials != 1 {
		t.Errorf("dialled %d times; the retry belongs on the existing connection", dials)
	}
	if seeds != 2 {
		t.Errorf("seed ran %d times; once it succeeds it must stop", seeds)
	}
	if got := conn.subscribed(); len(got) != 1 {
		t.Errorf("subscribed %v; a seed retry must not subscribe again", got)
	}
}

// #616 B4: a subscribe that loses a race with a reconnect must not land on the
// replaced connection and mark itself done for the new one.
func TestActivateRefusesAReplacedConnection(t *testing.T) {
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	old, cur := &fakeConn{}, &fakeConn{}
	s.adopt(s.config(), old, MechPlain, nil, sessionFacts{})
	s.adopt(s.config(), cur, MechPlain, nil, sessionFacts{})
	sub := &subscription{name: "core.get_jobs"}
	if err := s.activate(context.Background(), old, sub); err != nil {
		t.Fatal(err)
	}
	if len(old.subscribed()) != 0 {
		t.Error("subscribed on the replaced connection")
	}
	if err := s.activate(context.Background(), cur, sub); err != nil {
		t.Fatal(err)
	}
	if len(cur.subscribed()) != 1 {
		t.Error("the current connection was never subscribed")
	}
}

// A seed must not run while its subscribe is still in flight: claim marks the
// generation before Subscribe returns, and a ping-driven reseed landing in that
// window would snapshot a collection nothing is subscribed to yet.
func TestReseedWaitsForTheSubscribeToSucceed(t *testing.T) {
	release := make(chan struct{})
	var mu sync.Mutex
	var seeds int
	conn := &fakeConn{subscribe: func(string) error { <-release; return nil }}
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	s.adopt(s.config(), conn, MechPlain, nil, sessionFacts{})
	seed := func(context.Context) error {
		mu.Lock()
		defer mu.Unlock()
		seeds++
		return nil
	}

	done := make(chan error, 1)
	go func() { done <- s.Subscribe(context.Background(), "core.get_jobs", seed, nil) }()
	waitFor(t, "the subscribe to be in flight", func() bool { return len(conn.subscribed()) == 1 })

	s.reseed(context.Background())
	mu.Lock()
	early := seeds
	mu.Unlock()
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}

	if early != 0 {
		t.Errorf("seed ran %d times before its subscribe succeeded", early)
	}
	mu.Lock()
	defer mu.Unlock()
	if seeds != 1 {
		t.Errorf("seed ran %d times after activation, want 1", seeds)
	}
}

// A subscribe from a dead generation that fails late must not clear the claim
// the current generation holds, or the next activation subscribes twice.
func TestStaleFailedSubscribeKeepsTheNextGenerationsClaim(t *testing.T) {
	fail := make(chan struct{})
	old := &fakeConn{subscribe: func(string) error { <-fail; return errors.New("connection closed") }}
	cur := &fakeConn{}
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	s.adopt(s.config(), old, MechPlain, nil, sessionFacts{})
	sub := &subscription{name: "core.get_jobs"}

	done := make(chan error, 1)
	go func() { done <- s.activate(context.Background(), old, sub) }()
	waitFor(t, "the old subscribe to be in flight", func() bool { return len(old.subscribed()) == 1 })

	s.adopt(s.config(), cur, MechPlain, nil, sessionFacts{})
	if err := s.activate(context.Background(), cur, sub); err != nil {
		t.Fatal(err)
	}
	close(fail)
	<-done

	if err := s.activate(context.Background(), cur, sub); err != nil {
		t.Fatal(err)
	}
	if n := len(cur.subscribed()); n != 1 {
		t.Errorf("current generation subscribed %d times, want 1; a stale failure cleared its claim", n)
	}
}
