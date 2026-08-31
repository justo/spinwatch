package platform

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	truenas "github.com/truenas/api-client-go"
)

// Every allowlisted method must be reachable by READONLY_ADMIN, which is
// defined as every role ending in _READ. A role that is neither that nor
// no_authz_required is either outside the credential's reach or capable of
// mutating — and a private method has no public role at all, so this is also
// where a private one would fail.
func TestAllowlistRolesAreReadOnly(t *testing.T) {
	for _, m := range Methods() {
		if m.Role == roleUnauthenticated {
			continue
		}
		if !strings.HasSuffix(m.Role, "_READ") {
			t.Errorf("%s: role %q is neither %s nor a _READ role; READONLY_ADMIN cannot call it",
				m.Name, m.Role, roleUnauthenticated)
		}
	}
}

func TestAllowlistHasNoMutatingMethods(t *testing.T) {
	// CRUDService derives .query's role as _READ and READ_RESOURCE_BLACKLIST
	// excludes the mutators, so these can never be granted — but a
	// copy-pasted entry should fail the build here rather than at runtime.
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

	// Refused before the connection is consulted: an unconfigured supervisor
	// must still reject the method rather than report itself unreachable.
	if strings.Contains(err.Error(), "unreachable") {
		t.Fatalf("allowlist must be checked before the connection: %v", err)
	}
}

func TestSubscribeRefusesCollectionsOffTheAllowlist(t *testing.T) {
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	err := s.Subscribe(context.Background(), "user.query", nil, nil)
	assertIs(t, err, ErrNotAllowed)
}

// The structural guarantee behind "no private methods": the session declares
// private_methods false, so middlewared refuses one before it runs. If this
// ever flips, an allowlist review is no longer the only thing standing between
// the probe and a private call.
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

// core.get_methods returns public methods only unless it is passed "ALL". A
// private method could only enter the capability map through that argument.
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
