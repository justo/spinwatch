package platform

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"testing"
	"time"
)

const fakeKey = "7-notarealkeyjustatestvalue"

// The key must not survive any path that renders a value. This is the whole
// guarantee behind "never logged, masked in diagnostics and support bundles,
// never returned by an API read".
func TestSecretIsMaskedOnEveryRenderingPath(t *testing.T) {
	s := Secret(fakeKey)

	for _, got := range []string{
		s.String(),
		fmt.Sprint(s),
		fmt.Sprintf("%s", s),
		fmt.Sprintf("%v", s),
		fmt.Sprintf("%q", s),
		fmt.Sprintf("%#v", s),
		fmt.Sprintf("%+v", struct{ Key Secret }{s}),
	} {
		if strings.Contains(got, fakeKey) {
			t.Errorf("rendered %q", got)
		}
	}

	encoded, err := json.Marshal(map[string]Secret{"api_key": s})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if bytes.Contains(encoded, []byte(fakeKey)) {
		t.Errorf("json = %s", encoded)
	}
	if s.Reveal() != fakeKey {
		t.Error("Reveal must return the key; it is the one deliberate way out")
	}
}

func TestConfigLoggingNeverCarriesTheKey(t *testing.T) {
	var buf bytes.Buffer
	log := slog.New(slog.NewTextHandler(&buf, nil))
	cfg := Config{Host: "mynas.example", Username: "spinwatch", Key: Secret(fakeKey), TLSSkipVerify: true}

	log.Info("platform: connected", "config", cfg)
	log.Error("platform: failed", "config", cfg, "key", cfg.Key)

	if strings.Contains(buf.String(), fakeKey) {
		t.Errorf("log carried the key: %s", buf.String())
	}
	if !strings.Contains(buf.String(), "mynas.example") {
		t.Error("redaction removed the diagnosable part too")
	}
}

func TestStatusNeverCarriesTheKey(t *testing.T) {
	now := time.Now()
	s := newTestSupervisor(t, Config{
		Host: "mynas.example", Username: "spinwatch", Key: Secret(fakeKey), TLSSkipVerify: true,
	}, nil)
	// A path the client puts in an error message verbatim: the key may be
	// given as a file path, and then the path is the secret.
	s.lastErr = scrub("Key file not found: "+fakeKey, Secret(fakeKey))
	s.lastConnected = &now

	encoded, err := json.Marshal(s.Status())
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if bytes.Contains(encoded, []byte(fakeKey)) {
		t.Errorf("status = %s", encoded)
	}
	if !bytes.Contains(encoded, []byte(`"key_configured":true`)) {
		t.Errorf("status must still say a key is set: %s", encoded)
	}
}

func TestURI(t *testing.T) {
	for _, tc := range []struct{ host, want string }{
		{"host.docker.internal", "wss://host.docker.internal/api/current"},
		{"mynas.example:8443", "wss://mynas.example:8443/api/current"},
		{"https://mynas.example", "wss://mynas.example/api/current"},
		{"http://127.0.0.1:9999", "ws://127.0.0.1:9999/api/current"},
		{"ws://127.0.0.1:9999/api/current", "ws://127.0.0.1:9999/api/current"},
		{"https://192.168.1.20/ui/dashboard", "wss://192.168.1.20/api/current"},
		{"mynas.lan:8443/ui/dashboard?x=1", "wss://mynas.lan:8443/api/current"},
		{"wss://mynas.example/api/v25.10.0", "wss://mynas.example/api/v25.10.0"},
		{"", ""},
		{"ssh://mynas.example", ""},
	} {
		if got := (Config{Host: tc.host}).URI(); got != tc.want {
			t.Errorf("Config{Host: %q}.URI() = %q, want %q", tc.host, got, tc.want)
		}
	}
}

func TestFromEnv(t *testing.T) {
	env := map[string]string{
		"PLATFORM_HOST":     " host.docker.internal ",
		"PLATFORM_API_USER": "spinwatch",
		"PLATFORM_API_KEY":  fakeKey,
	}
	cfg := FromEnv(func(k string) string { return env[k] })

	if cfg.Host != "host.docker.internal" || cfg.Username != "spinwatch" || cfg.Key.Reveal() != fakeKey {
		t.Fatalf("cfg = %+v", cfg)
	}
	// TrueNAS ships a self-signed certificate, so verification is off unless
	// the operator turns it on.
	if !cfg.TLSSkipVerify {
		t.Error("TLSSkipVerify should default to true")
	}
	if cfg.Mechanism != MechAuto {
		t.Errorf("Mechanism = %q, want auto", cfg.Mechanism)
	}

	env["PLATFORM_TLS_SKIP_VERIFY"] = "false"
	env["PLATFORM_AUTH_MECH"] = "SCRAM"
	cfg = FromEnv(func(k string) string { return env[k] })
	if cfg.TLSSkipVerify {
		t.Error("PLATFORM_TLS_SKIP_VERIFY=false was ignored")
	}
	if cfg.Mechanism != MechSCRAM {
		t.Errorf("Mechanism = %q, want scram", cfg.Mechanism)
	}
}

func TestValidate(t *testing.T) {
	base := configuredTestConfig()

	if err := base.Validate(); err != nil {
		t.Fatalf("valid config rejected: %v", err)
	}
	if err := (Config{}).Validate(); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("empty config: %v", err)
	}

	for _, tc := range []struct {
		name  string
		mut   func(*Config)
		names string
	}{
		{"no host", func(c *Config) { c.Host = "" }, "PLATFORM_HOST"},
		{"no user", func(c *Config) { c.Username = "" }, "PLATFORM_API_USER"},
		{"no key", func(c *Config) { c.Key = "" }, "PLATFORM_API_KEY"},
		{"bad mechanism", func(c *Config) { c.Mechanism = "kerberos" }, "PLATFORM_AUTH_MECH"},
		{"unusable host", func(c *Config) { c.Host = "ssh://mynas.example" }, "PLATFORM_HOST"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := base
			tc.mut(&cfg)
			err := cfg.Validate()
			if !errors.Is(err, ErrNotConfigured) {
				t.Fatalf("err = %v", err)
			}
			if !strings.Contains(err.Error(), tc.names) {
				t.Errorf("err = %v, want it to name %s", err, tc.names)
			}
		})
	}
}
