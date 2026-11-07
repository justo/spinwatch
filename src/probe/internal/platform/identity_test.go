package platform

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

func TestValidateReadsCandidateHostIdentity(t *testing.T) {
	for _, available := range []bool{true, false} {
		conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
			switch method {
			case "auth.me":
				return json.RawMessage(readonlyAuthMe(everyRole()...)), nil
			case "core.get_methods":
				return json.RawMessage(`{}`), nil
			case "system.host_id":
				if !available {
					return nil, errors.New("not permitted")
				}
				return json.RawMessage(`"aaa"`), nil
			}
			return json.RawMessage(`null`), nil
		}}
		s := newTestSupervisor(t, Config{}, dialing(conn, nil))
		got := s.Validate(t.Context(), configuredTestConfig())
		if !got.OK {
			t.Fatalf("identity availability must not disable monitoring: %+v", got)
		}
		want := ""
		if available {
			want = "aaa"
		}
		if got.HostID != want {
			t.Fatalf("host id = %q, want %q", got.HostID, want)
		}
		if !conn.closedNow() {
			t.Fatal("candidate connection was not closed")
		}
	}
}

func TestValidateReadsCandidateVersion(t *testing.T) {
	for _, tc := range []struct {
		name string
		raw  string
		want string
	}{
		{"targeted", `{"version":" 25.10.7 "}`, "25.10.7"},
		{"untargeted", `{"version":"27.0.0"}`, "27.0.0"},
		{"missing", `{}`, ""},
		{"malformed", `{"version":42}`, ""},
		{"unavailable", "", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
				switch method {
				case "auth.me":
					return json.RawMessage(readonlyAuthMe(everyRole()...)), nil
				case "core.get_methods":
					return json.RawMessage(`{}`), nil
				case "system.host_id":
					return json.RawMessage(`"aaa"`), nil
				case "system.info":
					if tc.raw == "" {
						return nil, errors.New("not permitted")
					}
					return json.RawMessage(tc.raw), nil
				}
				return json.RawMessage(`null`), nil
			}}
			s := newTestSupervisor(t, Config{}, dialing(conn, nil))
			got := s.Validate(t.Context(), configuredTestConfig())
			if !got.OK || got.HostID != "aaa" || got.Version != tc.want {
				t.Fatalf("candidate verdict = %+v, want authenticated identity and version %q", got, tc.want)
			}
			if !conn.closedNow() {
				t.Fatal("candidate connection was not closed")
			}
		})
	}
}
