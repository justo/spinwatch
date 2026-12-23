package platform

import (
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
)

const secretMask = "[redacted]"

// Secret renders as the mask through fmt, slog and encoding/json, so the value
// escapes only through Reveal (#154).
type Secret string

func (Secret) String() string { return secretMask }

func (Secret) GoString() string { return secretMask }

func (Secret) LogValue() slog.Value { return slog.StringValue(secretMask) }

func (Secret) MarshalJSON() ([]byte, error) { return []byte(`"` + secretMask + `"`), nil }

func (s Secret) Reveal() string { return string(s) }

func (s Secret) Empty() bool { return string(s) == "" }

// Mechanism selects how the API key authenticates. SCRAM is 27+ and PLAIN is
// everything before it, so no pinned value spans the support window and MechAuto
// is the default. A compatibility choice, not a security one.
type Mechanism string

const (
	MechAuto  Mechanism = "auto"
	MechSCRAM Mechanism = "scram"
	MechPlain Mechanism = "plain"
)

// Config reaches one middlewared. Host is a bare host or a full ws:// / wss://
// URI — never 127.0.0.1:6000, which 27 removes.
type Config struct {
	Host          string
	Username      string
	Key           Secret
	TLSSkipVerify bool
	Mechanism     Mechanism
}

func FromEnv(getenv func(string) string) Config {
	c := Config{
		Host:     strings.TrimSpace(getenv("PLATFORM_HOST")),
		Username: strings.TrimSpace(getenv("PLATFORM_API_USER")),
		Key:      Secret(strings.TrimSpace(getenv("PLATFORM_API_KEY"))),
		// TrueNAS ships a self-signed certificate.
		TLSSkipVerify: true,
		Mechanism:     MechAuto,
	}
	if raw := strings.TrimSpace(getenv("PLATFORM_TLS_SKIP_VERIFY")); raw != "" {
		if skip, err := strconv.ParseBool(raw); err == nil {
			c.TLSSkipVerify = skip
		}
	}
	if mechanism := strings.ToLower(strings.TrimSpace(getenv("PLATFORM_AUTH_MECH"))); mechanism != "" {
		c.Mechanism = Mechanism(mechanism)
	}
	return c
}

// Empty is the pre-setup state, and the only Config that may clear a live
// credential.
func (c Config) Empty() bool {
	return c.Host == "" && c.Username == "" && c.Key.Empty()
}

func (c Config) Configured() bool {
	return c.Host != "" && c.Username != "" && !c.Key.Empty()
}

// Validate names the missing field, so half a credential does not read like
// the pre-setup state.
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
		// Without any login typed before an @, which may hold a password.
		host := c.Host[strings.LastIndexByte(c.Host, '@')+1:]
		return fmt.Errorf("%w: PLATFORM_HOST is not a websocket address: %q", ErrNotConfigured, host)
	}
	switch c.Mechanism {
	case "", MechAuto, MechSCRAM, MechPlain:
	default:
		return fmt.Errorf("%w: unknown PLATFORM_AUTH_MECH %q", ErrNotConfigured, c.Mechanism)
	}
	return nil
}

// URI is the address to dial, or "" if Host cannot make one.
func (c Config) URI() string {
	raw := strings.TrimSpace(c.Host)
	if raw == "" {
		return ""
	}
	bare := !strings.Contains(raw, "://")
	if bare {
		raw = "wss://" + raw
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return ""
	}
	// The websocket client refuses a URL login and quotes it in the error.
	parsed.User = nil
	// A web UI address (pasted from the browser, path and all) means its API.
	webUI := true
	switch parsed.Scheme {
	case "ws", "wss":
		webUI = bare
	case "http":
		parsed.Scheme = "ws"
	case "https":
		parsed.Scheme = "wss"
	default:
		return ""
	}
	if webUI || parsed.Path == "" || parsed.Path == "/" {
		parsed.Path, parsed.RawPath, parsed.RawQuery, parsed.Fragment = "/api/current", "", "", ""
	}
	return parsed.String()
}

// TLS reports whether the URI is encrypted; SCRAM channel binding needs a peer
// certificate to hash.
func (c Config) TLS() bool {
	return strings.HasPrefix(c.URI(), "wss://")
}

func (c Config) LogValue() slog.Value {
	return slog.GroupValue(
		slog.String("uri", c.URI()),
		slog.String("username", c.Username),
		slog.Bool("tls_skip_verify", c.TLSSkipVerify),
		slog.String("mechanism", string(c.Mechanism)),
		slog.Bool("key_configured", !c.Key.Empty()),
	)
}
