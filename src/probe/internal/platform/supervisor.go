package platform

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"sync"
	"time"
)

const (
	defaultPingInterval = 30 * time.Second
	defaultMinBackoff   = time.Second
	defaultMaxBackoff   = time.Minute
	maxPingWait         = 10 * time.Second

	// CallRawContext applies no timeout of its own, so a caller passing no
	// deadline would hang forever on a half-open socket.
	callTimeout = 30 * time.Second
)

// Options has a usable zero value for every field.
type Options struct {
	Config       Config
	Log          *slog.Logger
	Dial         DialFunc
	Target       TargetFunc
	PingInterval time.Duration
	MinBackoff   time.Duration
	MaxBackoff   time.Duration
}

// Supervisor owns the single connection to middlewared. The upstream client
// dials once and exposes no Done() to select on, so the redial is ours.
type Supervisor struct {
	log          *slog.Logger
	dial         DialFunc
	target       TargetFunc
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
	priv          *Privilege
	key           *KeyStatus
	subs          []*subscription
	gen           uint64
}

// New does not connect; Run does.
func New(opts Options) *Supervisor {
	s := &Supervisor{
		log:          opts.Log,
		dial:         opts.Dial,
		target:       opts.Target,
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
	if s.target == nil {
		s.target = LocalTarget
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

		s.adopt(cfg, conn, mech, caps, s.inspect(ctx, conn, cfg))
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
			// Off this goroutine: a seed may take callTimeout, and wake must stay read.
			go s.reseed(ctx)
		}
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
		s.observe(method, conn, err)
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
