package platform

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	truenas "github.com/truenas/api-client-go"
)

// The live 25.10.6 shape, recorded on #243. `roles` is ejson-wrapped, which is
// the whole reason roleSet exists.
const rootAuthMe = `{
  "pw_name": "root",
  "privilege": {
    "roles": {"$set": ["FULL_ADMIN", "READONLY_ADMIN", "DISK_READ"]},
    "allowlist": [{"method": "*", "resource": "*"}],
    "web_shell": true,
    "webui_access": true
  },
  "account_attributes": ["LOCAL", "API_KEY", "SYS_ADMIN"]
}`

func readonlyAuthMe(roles ...string) string {
	encoded, err := json.Marshal(roles)
	if err != nil {
		panic(err)
	}
	return `{"pw_name":"spinwatch","privilege":{"roles":{"$set":` + string(encoded) +
		`},"allowlist":[]},"account_attributes":["LOCAL","API_KEY"]}`
}

func everyRole() []string {
	return append(RequiredRoles(), OptionalRoles()...)
}

func decodeAuthMe(t *testing.T, payload string) Privilege {
	t.Helper()
	conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
		if method != "auth.me" {
			t.Fatalf("called %s, want auth.me", method)
		}
		return json.RawMessage(payload), nil
	}}
	priv, err := fetchPrivilege(t.Context(), conn)
	if err != nil {
		t.Fatalf("fetchPrivilege: %v", err)
	}
	return priv
}

func TestRolesDecodeThroughTheEjsonSetWrapper(t *testing.T) {
	priv := decodeAuthMe(t, rootAuthMe)
	if !slices.Contains(priv.Roles, "READONLY_ADMIN") {
		t.Fatalf("roles = %v, want the $set contents", priv.Roles)
	}
}

func TestPlainRoleArrayStillDecodes(t *testing.T) {
	priv := decodeAuthMe(t, `{"pw_name":"x","privilege":{"roles":["DISK_READ"],"allowlist":[]},"account_attributes":[]}`)
	if !slices.Contains(priv.Roles, "DISK_READ") {
		t.Fatalf("roles = %v, want DISK_READ", priv.Roles)
	}
}

func TestAWildcardAllowlistIdentifiesAFullAdminKey(t *testing.T) {
	priv := decodeAuthMe(t, rootAuthMe)
	if !priv.FullAdmin {
		t.Fatal("a key with method:* resource:* should read as full admin")
	}
	if !priv.Usable() || len(priv.MissingRequired) > 0 {
		t.Fatalf("a full-admin key must never be blocked: %+v", priv)
	}
}

func TestAScopedKeyIsNotFullAdmin(t *testing.T) {
	priv := decodeAuthMe(t, readonlyAuthMe(everyRole()...))
	if priv.FullAdmin {
		t.Fatal("a key with an empty allowlist and no FULL_ADMIN role read as full admin")
	}
	if !priv.Usable() {
		t.Fatalf("a key holding every allowlist role should pass: %+v", priv.MissingRequired)
	}
	if len(priv.MissingOptional) > 0 {
		t.Fatalf("missing optional = %v, want none", priv.MissingOptional)
	}
}

func TestAKeyMissingARequiredRoleIsBlockedAndNamed(t *testing.T) {
	var without []string
	for _, role := range everyRole() {
		if role != "DISK_READ" {
			without = append(without, role)
		}
	}
	priv := decodeAuthMe(t, readonlyAuthMe(without...))
	if priv.Usable() {
		t.Fatal("a key without DISK_READ can't discover drives and must be blocked")
	}
	if !slices.Contains(priv.MissingRequired, "DISK_READ") {
		t.Fatalf("missing required = %v, want DISK_READ", priv.MissingRequired)
	}
	if msg := missingRoleMessage(priv); !strings.Contains(msg, "DISK_READ") || !strings.Contains(msg, "spinwatch") {
		t.Fatalf("message = %q, want it to name the role and the user", msg)
	}
}

func TestAMissingOptionalRoleOnlyCostsAFeature(t *testing.T) {
	roles := []string{"DISK_READ"}
	priv := decodeAuthMe(t, readonlyAuthMe(roles...))
	if !priv.Usable() {
		t.Fatalf("DISK_READ alone should still run the app: %v", priv.MissingRequired)
	}
	if !slices.Contains(priv.MissingOptional, "APPS_READ") {
		t.Fatalf("missing optional = %v, want APPS_READ among them", priv.MissingOptional)
	}
}

func TestDISKREADIsTheOnlyHardRequirement(t *testing.T) {
	if got := RequiredRoles(); len(got) != 1 || got[0] != "DISK_READ" {
		t.Fatalf("RequiredRoles() = %v — widening this blocks first runs, so it needs a deliberate change", got)
	}
}

func dialing(conn Conn, err error) DialFunc {
	return func(context.Context, string, *truenas.Options) (Conn, error) { return conn, err }
}

func TestValidateReportsAUsableKey(t *testing.T) {
	conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
		switch method {
		case "auth.me":
			return json.RawMessage(readonlyAuthMe(everyRole()...)), nil
		case "core.get_methods":
			return json.RawMessage(`{}`), nil
		}
		return json.RawMessage(`null`), nil
	}}
	s := newTestSupervisor(t, Config{}, dialing(conn, nil))

	verdict := s.Validate(t.Context(), configuredTestConfig())
	if !verdict.OK || verdict.Code != VerdictOK {
		t.Fatalf("verdict = %+v, want ok", verdict)
	}
	if !conn.closedNow() {
		t.Fatal("Validate leaked its connection — it must never adopt one")
	}
}

func TestValidateSeparatesRejectionFromUnreachability(t *testing.T) {
	rejected := newTestSupervisor(t, Config{}, dialing(&fakeConn{
		login: func(string, string, *truenas.APIKeyOptions) error { return errors.New("[EPERM] bad key") },
	}, nil))
	if got := rejected.Validate(t.Context(), configuredTestConfig()); got.Code != VerdictAuthFailed {
		t.Fatalf("code = %q, want %q", got.Code, VerdictAuthFailed)
	}

	unreachable := newTestSupervisor(t, Config{}, dialing(nil, errors.New("connection refused")))
	got := unreachable.Validate(t.Context(), configuredTestConfig())
	if got.Code != VerdictUnreachable {
		t.Fatalf("code = %q, want %q", got.Code, VerdictUnreachable)
	}
	if !strings.Contains(got.Message, "mynas.example") {
		t.Fatalf("message = %q, want it to name the host the operator typed", got.Message)
	}
}

func TestValidateNeverEchoesTheKey(t *testing.T) {
	cfg := configuredTestConfig()
	cfg.Key = Secret("1-supersecret")
	s := newTestSupervisor(t, Config{}, dialing(&fakeConn{
		login: func(_, key string, _ *truenas.APIKeyOptions) error { return errors.New("rejected: " + key) },
	}, nil))

	if msg := s.Validate(t.Context(), cfg).Message; strings.Contains(msg, "supersecret") {
		t.Fatalf("verdict leaked the key: %q", msg)
	}
}

func TestValidateRefusesHalfACredentialWithoutDialing(t *testing.T) {
	dialed := false
	s := newTestSupervisor(t, Config{}, func(context.Context, string, *truenas.Options) (Conn, error) {
		dialed = true
		return &fakeConn{}, nil
	})
	got := s.Validate(t.Context(), Config{Host: "mynas.example"})
	if got.Code != VerdictInvalid {
		t.Fatalf("code = %q, want %q", got.Code, VerdictInvalid)
	}
	if dialed {
		t.Fatal("dialled with no key")
	}
}

func TestConnectRecordsThePrivilegeOnStatus(t *testing.T) {
	conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
		if method == "auth.me" {
			return json.RawMessage(rootAuthMe), nil
		}
		return json.RawMessage(`{}`), nil
	}}
	s := newTestSupervisor(t, configuredTestConfig(), dialing(conn, nil))
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	go s.Run(ctx) //nolint:errcheck

	waitFor(t, "privilege on status", func() bool { return s.Status().Privilege != nil })
	if !s.Status().Privilege.FullAdmin {
		t.Fatal("status should carry the full-admin verdict so Settings can advise on it")
	}
}
