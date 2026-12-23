package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http/httptrace"
	"net/netip"
	"net/url"
	"slices"
	"sync/atomic"
	"time"

	truenas "github.com/truenas/api-client-go"
)

// One budget per connect stage, never one shared across all of them: a slow
// stage that still succeeds must not bankrupt the next and get a working
// connection discarded as unreachable.
const (
	dialTimeout   = 15 * time.Second
	loginTimeout  = 45 * time.Second
	detectTimeout = 15 * time.Second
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
	u, err := url.Parse(uri)
	if err != nil {
		return nil, ErrNotConfigured
	}
	if u.Scheme == "wss" && (opts == nil || !opts.InsecureSkipVerify) && net.ParseIP(u.Hostname()) == nil {
		mine, err := hostAddrs(hostProc)
		if err != nil {
			return nil, fmt.Errorf("%w: cannot read host addresses: %w", ErrUnreachable, err)
		}
		return dialCheckedName(ctx, uri, opts, mine)
	}
	return dialWebsocket(ctx, uri, opts)
}

// Certificate verification needs the name, so the client resolves it again.
// Check the socket peer before login and fail closed if the client stops reporting it.
func dialCheckedName(ctx context.Context, uri string, opts *truenas.Options, mine []netip.Addr) (Conn, error) {
	var local atomic.Bool
	ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) {
			addr, ok := info.Conn.RemoteAddr().(*net.TCPAddr)
			local.Store(ok && containsAddr(mine, addr.AddrPort().Addr().Unmap()))
		},
	})
	conn, err := dialWebsocket(ctx, uri, opts)
	if err != nil {
		return nil, err
	}
	if !local.Load() {
		conn.Close()
		return nil, ErrNotThisNAS
	}
	return conn, nil
}

func dialWebsocket(ctx context.Context, uri string, opts *truenas.Options) (Conn, error) {
	c, err := truenas.ConnectContext(ctx, uri, opts)
	if err != nil {
		return nil, err
	}
	return c, nil
}

func (s *Supervisor) connect(ctx context.Context, cfg Config) (Conn, Mechanism, map[string]Capability, error) {
	conn, mech, err := s.authenticate(ctx, cfg)
	if err != nil {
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

// OpenSession dials and logs cfg in on a connection of its own, which the caller
// closes. Only #430's lent write key uses it: nothing here keeps cfg or the conn.
func (s *Supervisor) OpenSession(ctx context.Context, cfg Config) (Conn, error) {
	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("%w: %s", ErrNotConfigured, scrub(err.Error(), cfg.Key))
	}
	conn, _, err := s.authenticate(ctx, cfg)
	return conn, err
}

func (s *Supervisor) authenticate(ctx context.Context, cfg Config) (Conn, Mechanism, error) {
	dialCtx, cancel := context.WithTimeout(ctx, dialTimeout)
	uris, err := s.target(dialCtx, cfg.URI(), !cfg.TLSSkipVerify)
	if err != nil {
		cancel()
		return nil, "", err
	}
	var conn Conn
	var errs []error
	for _, uri := range uris {
		var err error
		conn, err = s.dial(dialCtx, uri, &truenas.Options{
			InsecureSkipVerify: cfg.TLSSkipVerify,
			// Never true: this is what makes middlewared refuse a private method
			// on the session before it runs.
			PrivateMethods: false,
			Logger:         s.log,
		})
		if err == nil {
			break
		}
		errs = append(errs, err)
	}
	cancel()
	if conn == nil {
		return nil, "", fmt.Errorf("%w: dial %s: %w", ErrUnreachable, cfg.URI(), errors.Join(errs...))
	}

	negCtx, cancel := context.WithTimeout(ctx, detectTimeout)
	mech, err := s.negotiate(negCtx, conn, cfg)
	cancel()
	if err != nil {
		conn.Close()
		return nil, "", err
	}
	if err := s.login(ctx, conn, cfg, mech); err != nil {
		conn.Close()
		return nil, "", err
	}
	return conn, mech, nil
}

// sessionFacts is what the connection can tell us about the credential itself,
// as opposed to the data it reaches.
type sessionFacts struct {
	priv *Privilege
	key  *KeyStatus
	// keyKnown tells "no expiry" from "could not read it" (#616).
	keyKnown bool
}

// Best-effort, both halves: the connection is already authenticated, so a
// failure here costs an advisory (#243), never the session. A key whose user
// lacks API_KEY_READ simply has no expiry to warn about — which the missing
// optional role already explains in the UI.
func (s *Supervisor) inspect(ctx context.Context, conn Conn, cfg Config) sessionFacts {
	var facts sessionFacts

	privCtx, cancel := context.WithTimeout(ctx, detectTimeout)
	priv, err := fetchPrivilege(privCtx, conn)
	cancel()
	if err != nil {
		s.log.Debug("platform: auth.me unavailable", "err", err)
	} else {
		facts.priv = &priv
	}

	keyCtx, cancel := context.WithTimeout(ctx, detectTimeout)
	key, err := fetchKeyStatus(keyCtx, conn, cfg)
	cancel()
	if err != nil {
		s.log.Debug("platform: api_key.query unavailable", "err", err)
	} else {
		facts.key, facts.keyKnown = key, true
	}
	return facts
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
		// Raises before login from 25.04.2 through at least 25.10.7 (seen on the rig).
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
		return fmt.Errorf("%w: %s", ErrAuth, quotedText.ReplaceAllString(scrub(err.Error(), cfg.Key), secretMask))
	case <-loginCtx.Done():
		conn.Close()
		return fmt.Errorf("%w: login did not complete within %s", ErrUnreachable, loginTimeout)
	}
}
