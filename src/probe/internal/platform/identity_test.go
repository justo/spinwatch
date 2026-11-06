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
