package platform

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"testing"
	"time"

	truenas "github.com/truenas/api-client-go"
)

// The client trims and quotes the key material it cannot parse, so the text in
// its error need not match the configured value byte for byte.
func TestScrubCoversTheFormsTheClientReports(t *testing.T) {
	for _, tc := range []struct{ name, key, msg string }{
		{"trimmed", " fictionalkey1 \n", `not a key/value pair: "fictionalkey1"`},
		{"quoted", `fictional"key\1`, `not a key/value pair: "fictional\"key\\1"`},
		{"one line of several", "[KEY]\nfictionalkey1\n", `line 2: not a key/value pair: "fictionalkey1"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := scrub(tc.msg, Secret(tc.key))
			if strings.Contains(got, "fictional") || !strings.Contains(got, secretMask) {
				t.Errorf("scrub = %q", got)
			}
			if !strings.Contains(got, "not a key/value pair") {
				t.Errorf("scrub removed the reason: %q", got)
			}
		})
	}
	if got := scrub("no key was given", Secret(" \n")); got != "no key was given" {
		t.Errorf("a blank key rewrote the message: %q", got)
	}
}

// Runs the real client: only it decides what a malformed key's error says.
func TestMalformedKeyStaysOutOfStatusAndLogs(t *testing.T) {
	const secret = "fictionalmaterialwithoutanid"
	_, cfg := startFakeMiddleware(t)
	cfg.Key = Secret(secret + " \n")
	var logs bytes.Buffer
	s := New(Options{
		Config: cfg, Target: anyTarget,
		Log:        slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
		MinBackoff: time.Millisecond, MaxBackoff: time.Millisecond,
	})

	_, err := s.OpenSession(context.Background(), cfg)
	if !errors.Is(err, ErrAuth) {
		t.Fatalf("err = %v, want ErrAuth", err)
	}
	if strings.Contains(err.Error(), secret) {
		t.Errorf("error carries the key: %v", err)
	}
	s.recordFailure(cfg, err)
	status, err := json.Marshal(s.Status())
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(status), secret) || strings.Contains(logs.String(), secret) {
		t.Errorf("key reached status or logs:\n%s\n%s", status, logs.String())
	}
}

func TestDroppedConnectionLogsAreScrubbed(t *testing.T) {
	cfg := configuredTestConfig()
	cause := errors.New("socket closed near " + cfg.Key.Reveal())
	for name, drop := range map[string]func(*Supervisor, Conn){
		"ping": func(s *Supervisor, _ Conn) { s.recordDrop(cause) },
		"call": func(s *Supervisor, conn Conn) { s.observe("disk.query", conn, cause) },
	} {
		t.Run(name, func(t *testing.T) {
			var logs bytes.Buffer
			conn := &fakeConn{}
			s := New(Options{Config: cfg, Log: slog.New(slog.NewTextHandler(&logs, nil))})
			s.conn = conn
			drop(s, conn)
			if !strings.Contains(logs.String(), "connection lost") {
				t.Fatalf("nothing logged: %q", logs.String())
			}
			if strings.Contains(logs.String(), cfg.Key.Reveal()) {
				t.Errorf("log carries the key: %s", logs.String())
			}
		})
	}
}

// A browser address may carry a login. The websocket client refuses one and
// quotes the whole address in its error.
func TestHostLoginIsNeverDialledOrReported(t *testing.T) {
	const password = "fictionalpassword"
	for _, host := range []string{
		"https://admin:" + password + "@mynas.example/ui",
		"wss://admin:" + password + "@mynas.example/api/current",
		"admin:" + password + "@mynas.example",
	} {
		if got := (Config{Host: host}).URI(); got != "wss://mynas.example/api/current" {
			t.Errorf("URI() = %q", got)
		}
	}
	for _, host := range []string{
		"ssh://admin:" + password + "@mynas.example",
		"wss://admin:" + password + "%zz@mynas.example",
	} {
		cfg := configuredTestConfig()
		cfg.Host = host
		err := cfg.Validate()
		if !errors.Is(err, ErrNotConfigured) {
			t.Fatalf("Validate() = %v", err)
		}
		if strings.Contains(err.Error(), password) || !strings.Contains(err.Error(), "mynas.example") {
			t.Errorf("Validate() = %v, want the host without its login", err)
		}
	}
}

func TestClearingTheCredentialClosesTheSession(t *testing.T) {
	conn := &fakeConn{}
	s := newTestSupervisor(t, configuredTestConfig(), func(context.Context, string, *truenas.Options) (Conn, error) {
		return conn, nil
	})
	runSupervisor(t, s)
	waitFor(t, "connected", func() bool { return s.Status().State == StateConnected })

	if err := s.SetCredential(Config{}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "the session to close", func() bool {
		conn.mu.Lock()
		defer conn.mu.Unlock()
		return conn.closed
	})
	assertIs(t, s.Call(context.Background(), "disk.query", nil), ErrNotConfigured)
	if got := s.Status(); got.State != StateDisabled || got.KeyConfigured || got.Privilege != nil {
		t.Errorf("status after clearing = %+v", got)
	}
}
