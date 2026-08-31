package platform

import (
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
)

// secretMask is what a Secret renders as everywhere a value can be printed.
const secretMask = "[redacted]"

// Secret is credential material that must never reach a log line, an API
// response or a support bundle (#154). Every formatting path — fmt, slog,
// encoding/json — renders the mask instead, so the key can only escape through
// an explicit Reveal, which greps.
type Secret string

func (Secret) String() string { return secretMask }

func (Secret) GoString() string { return secretMask }

func (Secret) LogValue() slog.Value { return slog.StringValue(secretMask) }

func (Secret) MarshalJSON() ([]byte, error) { return []byte(`"` + secretMask + `"`), nil }

// Reveal returns the raw value. The only way out, and the only thing to audit.
func (s Secret) Reveal() string { return string(s) }

func (s Secret) Empty() bool { return string(s) == "" }

// Mechanism selects how the API key authenticates.
type Mechanism string

const (
	// MechAuto picks SCRAM when the server advertises it and PLAIN otherwise.
	// This is the default because the support window straddles the change:
	// SCRAM arrives in 26.0, and 25.04/25.10 have only PLAIN, so no pinned
	// choice works across the window. A compatibility setting, not a security
	// one — the shipping topology puts middlewared on the same host, one
	// docker-bridge hop away, and an adversary positioned to read that traffic
	// is already root and has the credential by easier means. The negotiated
	// result is reported in Status so it is diagnosable, not because it is
	// alarming.
	MechAuto Mechanism = "auto"
	// MechSCRAM refuses to authenticate against a server without SCRAM. Worth
	// pinning when PLATFORM_HOST is a *remote* NAS rather than this one, which
	// the config permits and the default does not do.
	MechSCRAM Mechanism = "scram"
	MechPlain Mechanism = "plain"
)

// Config is everything needed to reach one middlewared. The zero value is
// unconfigured, which is a normal pre-setup state, not an error.
type Config struct {
	// Host is a bare host ("host.docker.internal", the address
	// add_extra_host(..., "host-gateway") pins) or a full ws:// / wss:// URI.
	// Never 127.0.0.1:6000 — that site exists on 25.04 and 25.10 and is
	// removed in 26.0; only the nginx-fronted endpoint spans the window.
	Host string
	// Username is the user the API key belongs to. Required: both auth
	// mechanisms name the user, and the key alone does not identify it.
	Username      string
	Key           Secret
	TLSSkipVerify bool
	Mechanism     Mechanism
}

// FromEnv reads the probe's platform configuration. getenv is injected so this
// is testable without touching the process environment.
func FromEnv(getenv func(string) string) Config {
	c := Config{
		Host:     strings.TrimSpace(getenv("PLATFORM_HOST")),
		Username: strings.TrimSpace(getenv("PLATFORM_API_USER")),
		Key:      Secret(strings.TrimSpace(getenv("PLATFORM_API_KEY"))),
		// TrueNAS ships a self-signed certificate, so verification is off by
		// default; the shipping catalog precedent (omni-infra-provider-truenas)
		// defaults the same way.
		TLSSkipVerify: true,
		Mechanism:     MechAuto,
	}
	if v := strings.TrimSpace(getenv("PLATFORM_TLS_SKIP_VERIFY")); v != "" {
		if b, err := strconv.ParseBool(v); err == nil {
			c.TLSSkipVerify = b
		}
	}
	if v := strings.ToLower(strings.TrimSpace(getenv("PLATFORM_AUTH_MECH"))); v != "" {
		c.Mechanism = Mechanism(v)
	}
	return c
}

// Empty reports whether nothing at all is set — the pre-setup state, and the
// only Config that may clear a live credential.
func (c Config) Empty() bool {
	return c.Host == "" && c.Username == "" && c.Key.Empty()
}

// Configured reports whether every required field is present. False is the
// pre-setup state (#243), not a misconfiguration.
func (c Config) Configured() bool {
	return c.Host != "" && c.Username != "" && !c.Key.Empty()
}

// Validate rejects a configuration that cannot be dialled. A partially filled
// one is a misconfiguration and says which field is missing; a wholly empty one
// is ErrNotConfigured.
func (c Config) Validate() error {
	if c.Empty() {
		return ErrNotConfigured
	}
	switch {
	case c.Host == "":
		return fmt.Errorf("%w: PLATFORM_HOST is empty", ErrNotConfigured)
	case c.Username == "":
		return fmt.Errorf("%w: PLATFORM_API_USER is empty", ErrNotConfigured)
	case c.Key.Empty():
		return fmt.Errorf("%w: PLATFORM_API_KEY is empty", ErrNotConfigured)
	}
	if c.URI() == "" {
		return fmt.Errorf("%w: PLATFORM_HOST is not a websocket address: %q", ErrNotConfigured, c.Host)
	}
	switch c.Mechanism {
	case "", MechAuto, MechSCRAM, MechPlain:
	default:
		return fmt.Errorf("%w: unknown PLATFORM_AUTH_MECH %q", ErrNotConfigured, c.Mechanism)
	}
	return nil
}

// URI is the websocket address to dial, or "" if Host cannot make one.
func (c Config) URI() string {
	raw := strings.TrimSpace(c.Host)
	if raw == "" {
		return ""
	}
	if !strings.Contains(raw, "://") {
		raw = "wss://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	switch u.Scheme {
	case "ws", "wss":
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	default:
		return ""
	}
	if u.Path == "" || u.Path == "/" {
		u.Path = "/api/current"
	}
	return u.String()
}

// TLS reports whether the dialled URI is encrypted. SCRAM channel binding needs
// a peer certificate, so a ws:// endpoint has to authenticate without it.
func (c Config) TLS() bool {
	return strings.HasPrefix(c.URI(), "wss://")
}

// LogValue keeps the key out of every log line that carries a Config.
func (c Config) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("uri", c.URI()),
		slog.String("username", c.Username),
		slog.Bool("tls_skip_verify", c.TLSSkipVerify),
		slog.String("mechanism", string(c.Mechanism)),
		slog.Bool("key_configured", !c.Key.Empty()),
	)
}
