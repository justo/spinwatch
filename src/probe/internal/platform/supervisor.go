package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	truenas "github.com/truenas/api-client-go"
)

const (
	defaultPingInterval = 30 * time.Second
	defaultMinBackoff   = time.Second
	defaultMaxBackoff   = time.Minute
	connectTimeout      = 20 * time.Second
	maxPingWait         = 10 * time.Second
)

// Conn is the part of the middleware client the supervisor uses.
// *truenas.Client satisfies it; tests substitute their own.
type Conn interface {
	CallRawContext(ctx context.Context, method string, params ...any) (json.RawMessage, error)
	PingContext(ctx context.Context) (string, error)
	LoginWithAPIKey(username, key string, opts *truenas.APIKeyOptions) error
	Subscribe(name string, cb truenas.EventCallback, opts *truenas.SubscribeOptions) (*truenas.Subscription, error)
	Close() error
}

// DialFunc opens one connection. Injected so the supervisor's reconnect
// behaviour is testable without a websocket or a NAS.
type DialFunc func(ctx context.Context, uri string, opts *truenas.Options) (Conn, error)

// Dial is the production DialFunc.
func Dial(ctx context.Context, uri string, opts *truenas.Options) (Conn, error) {
	c, err := truenas.ConnectContext(ctx, uri, opts)
	if err != nil {
		return nil, err
	}
	return c, nil
}

// Options configures a Supervisor. Every field has a usable zero value.
type Options struct {
	Config       Config
	Log          *slog.Logger
	Dial         DialFunc
	PingInterval time.Duration
	MinBackoff   time.Duration
	MaxBackoff   time.Duration
}

type subscription struct {
	name string
	seed func(context.Context) error
	cb   truenas.EventCallback
}

// Supervisor owns the single connection to middlewared and keeps it alive.
//
// The upstream client dials once, broadcasts an error to in-flight calls when
// the socket dies, and exposes no Done() to select on — so the redial is ours.
// Run holds the connection, pings it, and rebuilds it after a drop; Call and
// Subscribe use whatever it currently has and never wait for it.
type Supervisor struct {
	log          *slog.Logger
	dial         DialFunc
	pingInterval time.Duration
	minBackoff   time.Duration
	maxBackoff   time.Duration

	// wake kicks Run out of a backoff sleep or a ping wait. Buffered so a
	// signal is never lost and never blocks the sender.
	wake chan struct{}

	mu            sync.Mutex
	cfg           Config
	conn          Conn
	state         State
	mech          Mechanism
	lastErr       string
	lastConnected *time.Time
	attempts      int
	caps          map[string]Capability
	subs          []subscription
	warnedPlain   bool
}

// New builds a Supervisor. It does not connect; Run does.
func New(opts Options) *Supervisor {
	s := &Supervisor{
		log:          opts.Log,
		dial:         opts.Dial,
		pingInterval: opts.PingInterval,
		minBackoff:   opts.MinBackoff,
		maxBackoff:   opts.MaxBackoff,
		wake:         make(chan struct{}, 1),
		cfg:          opts.Config,
		state:        StateDisabled,
	}
	if s.log == nil {
		s.log = slog.Default()
	}
	if s.dial == nil {
		s.dial = Dial
	}
	if s.pingInterval <= 0 {
		s.pingInterval = defaultPingInterval
	}
	if s.minBackoff <= 0 {
		s.minBackoff = defaultMinBackoff
	}
	if s.maxBackoff < s.minBackoff {
		s.maxBackoff = max(defaultMaxBackoff, s.minBackoff)
	}
	if s.cfg.Configured() {
		s.state = StateConnecting
	}
	return s
}

// Name identifies the supervisor in sensor logging.
func (s *Supervisor) Name() string { return "platform" }

// Run connects and keeps reconnecting until ctx is cancelled. It returns nil on
// cancellation: a supervisor that gives up is a bug, so there is no other exit.
func (s *Supervisor) Run(ctx context.Context) error {
	defer s.dropConn()
	for ctx.Err() == nil {
		cfg := s.config()
		if err := cfg.Validate(); err != nil {
			s.setUnconfigured(err)
			if !s.sleep(ctx, s.maxBackoff) {
				return nil
			}
			continue
		}
		s.beginAttempt()

		conn, mech, caps, err := s.connect(ctx, cfg)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			delay := s.recordFailure(cfg, err)
			if !s.sleep(ctx, delay) {
				return nil
			}
			continue
		}

		s.adopt(conn, mech, caps)
		s.log.Info("platform: connected", "config", cfg, "mechanism", mech)
		s.activateSubscriptions(ctx)
		s.monitor(ctx)
		s.dropConn()
	}
	return nil
}

// monitor pings until the connection dies, the credential changes, or ctx ends.
// Ping is the health check because the client has no closed-channel to select
// on, and a silent subscription is otherwise indistinguishable from a quiet one.
func (s *Supervisor) monitor(ctx context.Context) {
	t := time.NewTicker(s.pingInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
			return
		case <-t.C:
			conn := s.current()
			if conn == nil {
				return
			}
			pingCtx, cancel := context.WithTimeout(ctx, min(s.pingInterval, maxPingWait))
			_, err := conn.PingContext(pingCtx)
			cancel()
			if err != nil {
				if ctx.Err() != nil {
					return
				}
				s.recordDrop(err)
				return
			}
		}
	}
}

func (s *Supervisor) connect(ctx context.Context, cfg Config) (Conn, Mechanism, map[string]Capability, error) {
	dialCtx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()

	conn, err := s.dial(dialCtx, cfg.URI(), &truenas.Options{
		InsecureSkipVerify: cfg.TLSSkipVerify,
		// Never true. middlewared rejects private methods for uid 33 — every
		// call through nginx, which is this whole path — and asking for them
		// anyway would be a session that could call one the day that changes.
		PrivateMethods: false,
		Logger:         s.log,
	})
	if err != nil {
		return nil, "", nil, fmt.Errorf("%w: dial %s: %w", ErrUnreachable, cfg.URI(), err)
	}

	mech, err := s.negotiate(dialCtx, conn, cfg)
	if err != nil {
		conn.Close()
		return nil, "", nil, err
	}
	if err := s.login(conn, cfg, mech); err != nil {
		conn.Close()
		return nil, "", nil, err
	}

	caps, err := detectCapabilities(dialCtx, conn)
	if err != nil {
		if errors.Is(err, ErrUnreachable) {
			conn.Close()
			return nil, "", nil, err
		}
		// A server that will not enumerate its own methods is still usable:
		// every capability stays unknown and calls correct it one at a time.
		s.log.Debug("platform: capability detection unavailable", "err", err)
	}
	return conn, mech, caps, nil
}

// negotiate picks the API-key mechanism. SCRAM arrives in 26.0, so across the
// current support window auto lands on PLAIN; the choice is reported in Status
// rather than being made silently.
func (s *Supervisor) negotiate(ctx context.Context, conn Conn, cfg Config) (Mechanism, error) {
	if cfg.Mechanism == MechSCRAM || cfg.Mechanism == MechPlain {
		return cfg.Mechanism, nil
	}
	raw, err := conn.CallRawContext(ctx, "auth.mechanism_choices")
	if err != nil {
		if transportShape(err) {
			return "", fmt.Errorf("%w: auth.mechanism_choices: %w", ErrUnreachable, err)
		}
		// Servers before 26.0 have no such method, and 25.04.2–25.10.2 carry a
		// backend bug that fails the unauthenticated call. Both mean no SCRAM.
		return MechPlain, nil
	}
	var choices []string
	if err := json.Unmarshal(raw, &choices); err == nil && slices.Contains(choices, "SCRAM") {
		return MechSCRAM, nil
	}
	return MechPlain, nil
}

func (s *Supervisor) login(conn Conn, cfg Config, mech Mechanism) error {
	opts := &truenas.APIKeyOptions{Mechanism: truenas.AuthMechSCRAM}
	if mech == MechPlain {
		opts.Mechanism = truenas.AuthMechPlain
		s.warnPlainOnce(cfg)
	} else {
		// Channel binding hashes the server's TLS certificate; a ws:// endpoint
		// has none to bind to.
		opts.DisableChannelBinding = !cfg.TLS()
	}
	if err := conn.LoginWithAPIKey(cfg.Username, cfg.Key.Reveal(), opts); err != nil {
		if transportShape(err) {
			return fmt.Errorf("%w: login: %w", ErrUnreachable, err)
		}
		// middlewared answered and refused: a wrong or expired key, a user
		// without API access, or a mechanism it will not do. All of them are
		// fixed by supplying a different credential, never by retrying.
		return fmt.Errorf("%w: %s", ErrAuth, scrub(err.Error(), cfg.Key))
	}
	return nil
}

// warnPlainOnce says out loud that the key is about to cross the wire in clear.
// With certificate verification off — the default, because TrueNAS ships a
// self-signed cert — TLS is not authenticating the peer, so this is the whole
// exposure. Pin PLATFORM_AUTH_MECH=scram to refuse it instead.
func (s *Supervisor) warnPlainOnce(cfg Config) {
	s.mu.Lock()
	warned := s.warnedPlain
	s.warnedPlain = true
	s.mu.Unlock()
	if warned {
		return
	}
	s.log.Warn("platform: authenticating with a plaintext API key; this server does not offer SCRAM",
		"tls", cfg.TLS(), "tls_skip_verify", cfg.TLSSkipVerify)
}

// Call invokes an allowlisted read method and decodes its result into out,
// which may be nil to discard it.
//
// It never blocks on the connection: with none, it fails immediately with the
// sentinel naming why. That is what keeps a restarting middlewared off the wake
// path's critical section.
func (s *Supervisor) Call(ctx context.Context, method string, out any, params ...any) error {
	if !Allowed(method) {
		return fmt.Errorf("%w: %s", ErrNotAllowed, method)
	}
	conn, err := s.ready()
	if err != nil {
		return err
	}
	raw, err := conn.CallRawContext(ctx, method, params...)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		s.observe(method, err)
		return classify(method, err)
	}
	s.setCapability(method, CapAvailable)
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("%s: decode result: %w", method, err)
	}
	return nil
}

// Subscribe registers a collection subscription for the supervisor's lifetime
// and re-establishes it on every reconnect.
//
// seed runs before each subscribe and may be nil. It exists because a
// subscription only carries what happens next: core.get_jobs does not replay
// jobs that were already running, so a reconnect that only re-subscribes
// silently loses everything that spanned the gap.
func (s *Supervisor) Subscribe(ctx context.Context, name string, seed func(context.Context) error, cb truenas.EventCallback) error {
	if !Allowed(name) {
		return fmt.Errorf("%w: %s", ErrNotAllowed, name)
	}
	sub := subscription{name: name, seed: seed, cb: cb}
	s.mu.Lock()
	s.subs = append(s.subs, sub)
	conn := s.conn
	s.mu.Unlock()
	if conn == nil {
		return nil // activated by the next connect
	}
	return s.activate(ctx, conn, sub)
}

func (s *Supervisor) activateSubscriptions(ctx context.Context) {
	s.mu.Lock()
	conn := s.conn
	subs := slices.Clone(s.subs)
	s.mu.Unlock()
	if conn == nil {
		return
	}
	for _, sub := range subs {
		if err := s.activate(ctx, conn, sub); err != nil && ctx.Err() == nil {
			s.log.Warn("platform: subscription not restored", "collection", sub.name, "err", err)
		}
	}
}

func (s *Supervisor) activate(ctx context.Context, conn Conn, sub subscription) error {
	if sub.seed != nil {
		if err := sub.seed(ctx); err != nil {
			return fmt.Errorf("seed %s: %w", sub.name, err)
		}
	}
	if _, err := conn.Subscribe(sub.name, sub.cb, nil); err != nil {
		return classify("subscribe "+sub.name, err)
	}
	return nil
}

// SetCredential replaces the configuration at runtime and reconnects with it,
// so a key issued from core's setup page (#243) applies without a restart. An
// entirely empty Config clears the credential; a partly filled one is rejected.
func (s *Supervisor) SetCredential(cfg Config) error {
	if !cfg.Empty() {
		if err := cfg.Validate(); err != nil {
			return err
		}
	}
	s.mu.Lock()
	changed := cfg != s.cfg
	s.cfg = cfg
	if changed {
		// A new credential invalidates everything the old one measured.
		s.caps = nil
		s.mech = ""
		s.lastErr = ""
		s.attempts = 0
		s.warnedPlain = false
	}
	s.mu.Unlock()
	if changed {
		s.kick()
	}
	return nil
}

// Status reports what the probe can currently do with the platform API. Safe to
// serve: it is built only from fields that cannot hold the key.
func (s *Supervisor) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Status{
		State:         s.state,
		URI:           s.cfg.URI(),
		Username:      s.cfg.Username,
		KeyConfigured: !s.cfg.Key.Empty(),
		TLSSkipVerify: s.cfg.TLSSkipVerify,
		Mechanism:     s.mech,
		LastError:     s.lastErr,
		LastConnected: s.lastConnected,
		Attempts:      s.attempts,
		Capabilities:  cloneCaps(s.caps),
	}
}

// Capability reports what is known about one method on the connected server.
func (s *Supervisor) Capability(method string) Capability {
	s.mu.Lock()
	defer s.mu.Unlock()
	if c, ok := s.caps[method]; ok {
		return c
	}
	return CapUnknown
}

func (s *Supervisor) config() Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg
}

func (s *Supervisor) current() Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.conn
}

// ready returns the live connection or the reason there is none, taking only a
// mutex to do it.
func (s *Supervisor) ready() (Conn, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn != nil {
		return s.conn, nil
	}
	var sentinel error
	switch s.state {
	case StateDisabled:
		sentinel = ErrNotConfigured
	case StateUnauthenticated:
		sentinel = ErrAuth
	default:
		sentinel = ErrUnreachable
	}
	if s.lastErr == "" {
		return nil, sentinel
	}
	return nil, fmt.Errorf("%w: %s", sentinel, s.lastErr)
}

func (s *Supervisor) setUnconfigured(err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state = StateDisabled
	s.conn = nil
	if s.cfg.Empty() {
		s.lastErr = ""
		return
	}
	// Half a credential is a misconfiguration, not the pre-setup state: say
	// which field is missing rather than looking like nothing was ever entered.
	s.lastErr = scrub(err.Error(), s.cfg.Key)
}

func (s *Supervisor) beginAttempt() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state != StateUnauthenticated {
		s.state = StateConnecting
	}
}

func (s *Supervisor) adopt(conn Conn, mech Mechanism, caps map[string]Capability) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.conn = conn
	s.state = StateConnected
	s.mech = mech
	s.lastErr = ""
	s.attempts = 0
	s.lastConnected = &now
	if caps != nil {
		s.caps = caps
	}
}

func (s *Supervisor) dropConn() {
	s.mu.Lock()
	conn := s.conn
	s.conn = nil
	if s.state == StateConnected {
		s.state = StateUnreachable
	}
	s.mu.Unlock()
	if conn != nil {
		conn.Close()
	}
}

func (s *Supervisor) recordFailure(cfg Config, err error) time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.attempts++
	s.lastErr = scrub(err.Error(), cfg.Key)
	if errors.Is(err, ErrAuth) {
		s.state = StateUnauthenticated
	} else {
		s.state = StateUnreachable
	}
	// The first failure is news; the ones after it are the same news on a
	// timer, and the loop retries forever.
	if s.attempts == 1 {
		s.log.Warn("platform: connection failed", "config", cfg, "err", s.lastErr)
	} else {
		s.log.Debug("platform: connection failed", "attempt", s.attempts, "err", s.lastErr)
	}
	return s.backoffLocked()
}

// backoffLocked doubles from minBackoff up to maxBackoff. A rejected credential
// goes straight to the cap: the remedy is a different key, not another attempt,
// and SetCredential kicks the loop the moment one arrives.
func (s *Supervisor) backoffLocked() time.Duration {
	if s.state == StateUnauthenticated {
		return s.maxBackoff
	}
	d := s.minBackoff << min(max(s.attempts-1, 0), 16)
	if d <= 0 || d > s.maxBackoff {
		return s.maxBackoff
	}
	return d
}

func (s *Supervisor) recordDrop(err error) {
	s.mu.Lock()
	s.lastErr = scrub(err.Error(), s.cfg.Key)
	s.mu.Unlock()
	// Expected, not exceptional: middlewared restarts on every system update.
	s.log.Info("platform: connection lost, reconnecting", "err", err)
}

// observe updates what a call outcome proves about the server, and hands a dead
// connection back to Run rather than waiting for the next ping to find it.
func (s *Supervisor) observe(method string, err error) {
	if unsupportedMethod(err) {
		s.setCapability(method, CapUnavailable)
		return
	}
	if transportFailure(err) {
		s.recordDrop(err)
		s.kick()
	}
}

func (s *Supervisor) setCapability(method string, c Capability) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.caps == nil {
		s.caps = make(map[string]Capability, len(allowlist))
	}
	s.caps[method] = c
}

func (s *Supervisor) kick() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// sleep waits for d, a wake, or cancellation. False means ctx ended.
func (s *Supervisor) sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-s.wake:
		return true
	case <-t.C:
		return true
	}
}
