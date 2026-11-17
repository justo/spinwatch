package platform

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	truenas "github.com/truenas/api-client-go"
)

// The methods allowlisted on READONLY_ADMIN itself rather than a _READ role, pinned
// so the exemption below cannot quietly widen.
func TestAllowlistReadonlyAdminMethodsArePinned(t *testing.T) {
	var got []string
	for _, m := range Methods() {
		if m.Role == roleReadonlyAdmin {
			got = append(got, m.Name)
		}
	}
	if strings.Join(got, ",") != "system.info" {
		t.Errorf("methods on %s = %v, want only system.info", roleReadonlyAdmin, got)
	}
}

// READONLY_ADMIN is every role ending in _READ; a private method has no public
// role at all, so this is where one would fail too.
func TestAllowlistRolesAreReadOnly(t *testing.T) {
	for _, m := range Methods() {
		if m.Role == roleUnauthenticated || m.Role == roleReadonlyAdmin {
			continue
		}
		if !strings.HasSuffix(m.Role, "_READ") {
			t.Errorf("%s: role %q is neither %s nor a _READ role; READONLY_ADMIN cannot call it",
				m.Name, m.Role, roleUnauthenticated)
		}
	}
}

func TestAllowlistHasNoMutatingMethods(t *testing.T) {
	// Unreachable by the credential anyway; this catches a copy-pasted entry.
	mutators := []string{".create", ".update", ".delete", ".set_", ".do_", ".start", ".stop", ".restart"}
	for _, m := range Methods() {
		for _, verb := range mutators {
			if strings.Contains(m.Name, verb) {
				t.Errorf("%s: %q is a mutating method and must never be allowlisted", m.Name, verb)
			}
		}
	}
}

func TestAllowlistEntriesAreWellFormed(t *testing.T) {
	seen := map[string]bool{}
	for _, m := range Methods() {
		if seen[m.Name] {
			t.Errorf("%s: duplicate allowlist entry", m.Name)
		}
		seen[m.Name] = true
		if !strings.Contains(m.Name, ".") {
			t.Errorf("%q: not a service.method name", m.Name)
		}
		if m.Role == "" {
			t.Errorf("%s: no role recorded; the role is the reviewable invariant", m.Name)
		}
		if m.Why == "" {
			t.Errorf("%s: no reason recorded", m.Name)
		}
	}
}

func TestCallRefusesMethodsOffTheAllowlist(t *testing.T) {
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	err := s.Call(context.Background(), "user.create", nil)
	assertIs(t, err, ErrNotAllowed)

	if strings.Contains(err.Error(), "unreachable") {
		t.Fatalf("allowlist must be checked before the connection: %v", err)
	}
}

func TestSubscribeRefusesCollectionsOffTheAllowlist(t *testing.T) {
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	err := s.Subscribe(context.Background(), "user.query", nil, nil)
	assertIs(t, err, ErrNotAllowed)
}

// The structural half of "no private methods": middlewared refuses one on a
// session that declared private_methods false.
func TestConnectNeverRequestsPrivateMethods(t *testing.T) {
	var got *truenas.Options
	conn := &fakeConn{}
	s := newTestSupervisor(t, configuredTestConfig(), func(ctx context.Context, uri string, opts *truenas.Options) (Conn, error) {
		got = opts
		return conn, nil
	})
	if _, _, _, err := s.connect(context.Background(), configuredTestConfig()); err != nil {
		t.Fatalf("connect: %v", err)
	}
	if got == nil {
		t.Fatal("dial was never called")
	}
	if got.PrivateMethods {
		t.Error("PrivateMethods must stay false: private methods are rejected on the nginx path and slated to be prohibited outright")
	}
}

// "ALL" is the only way a private method could enter the capability map.
func TestCapabilityDetectionNeverAsksForPrivateMethods(t *testing.T) {
	conn := &fakeConn{
		call: func(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
			if method == "core.get_methods" && len(params) > 0 {
				t.Errorf("core.get_methods called with %v; arguments are how private methods get included", params)
			}
			return json.RawMessage(`{}`), nil
		},
	}
	if _, err := detectCapabilities(context.Background(), conn); err != nil {
		t.Fatalf("detectCapabilities: %v", err)
	}
}
