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
	maxPingWait         = 10 * time.Second

	// One budget per connect stage, never one shared across all of them: a slow
	// stage that still succeeds must not bankrupt the next and get a working
	// connection discarded as unreachable.
	dialTimeout   = 15 * time.Second
	loginTimeout  = 45 * time.Second
	detectTimeout = 15 * time.Second

	// CallRawContext applies no timeout of its own, so a caller passing no
	// deadline would hang forever on a half-open socket.
	callTimeout = 30 * time.Second
)

// Conn is the part of the middleware client the supervisor uses.
// *truenas.Client satisfies it.
type Conn interface {
	CallRawContext(ctx context.Context, method string, params ...any) (json.RawMessage, error)
	PingContext(ctx context.Context) (string, error)
	LoginWithAPIKey(username, key string, opts *truenas.APIKeyOptions) error
	Subscribe(name string, cb truenas.EventCallback, opts *truenas.SubscribeOptions) (*truenas.Subscription, error)
	Close() error
}

// DialFunc is injected so reconnect is testable without a websocket or a NAS.
type DialFunc func(ctx context.Context, uri string, opts *truenas.Options) (Conn, error)

// Dial is the production DialFunc.
func Dial(ctx context.Context, uri string, opts *truenas.Options) (Conn, error) {
	c, err := truenas.ConnectContext(ctx, uri, opts)
	if err != nil {
		return nil, err
	}
	return c, nil
}

// Options has a usable zero value for every field.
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
	// gen is the connection generation this was last activated on, so a
	// concurrent Subscribe and reconnect cannot both activate it and double
	// every callback.
	gen uint64
}

// Supervisor owns the single connection to middlewared. The upstream client
// dials once and exposes no Done() to select on, so the redial is ours.
type Supervisor struct {
	log          *slog.Logger
	dial         DialFunc
	pingInterval time.Duration
	minBackoff   time.Duration
	maxBackoff   time.Duration

	// Buffered, so a wake is never lost and never blocks the sender.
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
	subs          []*subscription
	gen           uint64
}

// New does not connect; Run does.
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

func (s *Supervisor) Name() string { return "platform" }

// Run reconnects until ctx is cancelled, and returns nil only then: a
// supervisor that gives up is a bug.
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
// Ping is the health check because a silent subscription is otherwise
// indistinguishable from a quiet one.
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
	dialCtx, cancel := context.WithTimeout(ctx, dialTimeout)
	conn, err := s.dial(dialCtx, cfg.URI(), &truenas.Options{
		InsecureSkipVerify: cfg.TLSSkipVerify,
		// Never true: this is what makes middlewared refuse a private method
		// on the session before it runs.
		PrivateMethods: false,
		Logger:         s.log,
	})
	cancel()
	if err != nil {
		return nil, "", nil, fmt.Errorf("%w: dial %s: %w", ErrUnreachable, cfg.URI(), err)
	}

	negCtx, cancel := context.WithTimeout(ctx, detectTimeout)
	mech, err := s.negotiate(negCtx, conn, cfg)
	cancel()
	if err != nil {
		conn.Close()
		return nil, "", nil, err
	}
	if err := s.login(ctx, conn, cfg, mech); err != nil {
		conn.Close()
		return nil, "", nil, err
	}

	capCtx, cancel := context.WithTimeout(ctx, detectTimeout)
	caps, err := detectCapabilities(capCtx, conn)
	cancel()
	if err != nil {
		if errors.Is(err, ErrUnreachable) {
			conn.Close()
			return nil, "", nil, err
		}
		// Still usable: capabilities stay unknown and calls correct them.
		s.log.Debug("platform: capability detection unavailable", "err", err)
	}
	return conn, mech, caps, nil
}

func (s *Supervisor) negotiate(ctx context.Context, conn Conn, cfg Config) (Mechanism, error) {
	if cfg.Mechanism == MechSCRAM || cfg.Mechanism == MechPlain {
		return cfg.Mechanism, nil
	}
	raw, err := conn.CallRawContext(ctx, "auth.mechanism_choices")
	if err != nil {
		if transportShape(err) {
			return "", fmt.Errorf("%w: auth.mechanism_choices: %w", ErrUnreachable, err)
		}
		// Absent before 26.0, and broken by a backend bug on 25.04.2–25.10.2.
		return MechPlain, nil
	}
	var choices []string
	if err := json.Unmarshal(raw, &choices); err == nil && slices.Contains(choices, "SCRAM") {
		return MechSCRAM, nil
	}
	return MechPlain, nil
}

// login authenticates. LoginWithAPIKey takes no context, so the deadline is
// enforced by closing the connection under it: the in-flight call then fails
// instead of holding Run for the client's own per-call timeout.
func (s *Supervisor) login(ctx context.Context, conn Conn, cfg Config, mech Mechanism) error {
	opts := &truenas.APIKeyOptions{Mechanism: truenas.AuthMechSCRAM}
	if mech == MechPlain {
		opts.Mechanism = truenas.AuthMechPlain
	} else {
		opts.DisableChannelBinding = !cfg.TLS()
	}

	done := make(chan error, 1)
	go func() { done <- conn.LoginWithAPIKey(cfg.Username, cfg.Key.Reveal(), opts) }()

	loginCtx, cancel := context.WithTimeout(ctx, loginTimeout)
	defer cancel()
	select {
	case err := <-done:
		if err == nil {
			return nil
		}
		if transportShape(err) {
			return fmt.Errorf("%w: login: %w", ErrUnreachable, err)
		}
		return fmt.Errorf("%w: %s", ErrAuth, scrub(err.Error(), cfg.Key))
	case <-loginCtx.Done():
		conn.Close()
		return fmt.Errorf("%w: login did not complete within %s", ErrUnreachable, loginTimeout)
	}
}

// Call decodes into out, which may be nil. It never blocks on the connection —
// that is what keeps a restarting middlewared off the wake path.
func (s *Supervisor) Call(ctx context.Context, method string, out any, params ...any) error {
	if !Allowed(method) {
		return fmt.Errorf("%w: %s", ErrNotAllowed, method)
	}
	conn, err := s.ready()
	if err != nil {
		return err
	}
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, callTimeout)
		defer cancel()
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

// Subscribe re-establishes on every reconnect. seed runs before each subscribe
// and may be nil; it exists because core.get_jobs does not replay jobs already
// running, so re-subscribing alone loses everything that spanned the gap.
func (s *Supervisor) Subscribe(ctx context.Context, name string, seed func(context.Context) error, cb truenas.EventCallback) error {
	if !Allowed(name) {
		return fmt.Errorf("%w: %s", ErrNotAllowed, name)
	}
	sub := &subscription{name: name, seed: seed, cb: cb}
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

// activate subscribes before seeding. An event arriving between the two is a
// duplicate the consumer drops by id; one arriving between a seed and a later
// subscribe is lost outright, which is the gap seed exists to close.
func (s *Supervisor) activate(ctx context.Context, conn Conn, sub *subscription) error {
	if !s.claim(sub) {
		return nil
	}
	if _, err := conn.Subscribe(sub.name, sub.cb, nil); err != nil {
		s.release(sub)
		return classify("subscribe "+sub.name, err)
	}
	if sub.seed != nil {
		if err := sub.seed(ctx); err != nil {
			return fmt.Errorf("seed %s: %w", sub.name, err)
		}
	}
	return nil
}

// claim reserves sub for the current connection, so Subscribe and a reconnect
// racing each other activate it exactly once.
func (s *Supervisor) claim(sub *subscription) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == nil || sub.gen == s.gen {
		return false
	}
	sub.gen = s.gen
	return true
}

// release undoes a claim whose subscribe failed, so the next connect retries it.
func (s *Supervisor) release(sub *subscription) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sub.gen = 0
}

// SetCredential reconnects with the new configuration, so a key from setup
// (#243) applies without a restart. An empty Config clears the credential.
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
		// A new credential invalidates everything the old one measured —
		// including StateUnauthenticated, which beginAttempt deliberately
		// preserves, and which would otherwise make Call report ErrAuth for a
		// key that has not been tried.
		s.caps = nil
		s.mech = ""
		s.lastErr = ""
		s.attempts = 0
		s.state = StateDisabled
		if cfg.Configured() {
			s.state = StateConnecting
		}
	}
	s.mu.Unlock()
	if changed {
		s.kick()
	}
	return nil
}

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

// ready returns the connection or the reason there is none, taking only a mutex
// to do it.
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
	// Half a credential is a misconfiguration, not the pre-setup state.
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
	s.gen++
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
	// The first failure is news; the rest are the same news on a timer.
	if s.attempts == 1 {
		s.log.Warn("platform: connection failed", "config", cfg, "err", s.lastErr)
	} else {
		s.log.Debug("platform: connection failed", "attempt", s.attempts, "err", s.lastErr)
	}
	return s.backoffLocked()
}

// backoffLocked doubles up to maxBackoff. A rejected credential goes straight
// to the cap: the remedy is a different key, and SetCredential kicks the loop
// the moment one arrives.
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

// observe records what a call outcome proves, and hands a dead connection back
// to Run rather than waiting for the next ping to find it.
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

// sleep returns false if ctx ended.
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
