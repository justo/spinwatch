package platform

// The methods here own every mutation of Supervisor's mutex-guarded fields.
// Keeping them together is what makes the state machine — disabled →
// connecting → connected → unreachable / unauthenticated — readable in one
// place rather than scattered through the connect loop.

import (
	"context"
	"errors"
	"fmt"
	"time"
)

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
		s.priv = nil
		s.key = nil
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
		Privilege:     s.priv,
		Key:           s.key,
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

// cfg is what conn was opened with. If SetCredential replaced it meanwhile, the
// facts describe the old key; drop them, and the pending kick reconnects.
func (s *Supervisor) adopt(cfg Config, conn Conn, mech Mechanism, caps map[string]Capability, facts sessionFacts) {
	now := time.Now()
	s.mu.Lock()
	defer s.mu.Unlock()
	if cfg != s.cfg {
		caps, facts = nil, sessionFacts{}
	}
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
	if facts.priv != nil {
		s.priv = facts.priv
	}
	// Unlike caps and priv, nil here can be an answer: a key with no expiry row
	// must clear a warning left by the previous one. A failed read is not one.
	if facts.keyKnown {
		s.key = facts.key
	}
}

func (s *Supervisor) dropConn() {
	s.mu.Lock()
	conn := s.conn
	s.conn = nil
	if s.state == StateConnected {
		s.state = StateUnreachable
	}
	// A kick from a call on this connection is stale now (#616 B1). Run rereads
	// the config, so a SetCredential kick drained here still applies.
	s.drainWake()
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
	msg := scrub(err.Error(), s.cfg.Key)
	s.lastErr = msg
	s.mu.Unlock()
	// Expected, not exceptional: middlewared restarts on every system update.
	s.log.Info("platform: connection lost, reconnecting", "err", msg)
}

// observe records what a call outcome on conn proves, and hands a dead
// connection back to Run rather than waiting for the next ping to find it.
func (s *Supervisor) observe(method string, conn Conn, err error) {
	if unsupportedMethod(err) {
		s.setCapability(method, CapUnavailable)
		return
	}
	if !transportFailure(err) {
		return
	}
	// Checked and kicked under one lock, so dropConn's drain cannot interleave.
	s.mu.Lock()
	msg := scrub(err.Error(), s.cfg.Key)
	current := conn == s.conn
	if current {
		s.lastErr = msg
		s.kick()
	}
	s.mu.Unlock()
	if current {
		s.log.Info("platform: connection lost, reconnecting", "err", msg)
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

func (s *Supervisor) drainWake() {
	select {
	case <-s.wake:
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
