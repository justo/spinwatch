package platform

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func TestKeyIDReadsTheIDPrefix(t *testing.T) {
	for _, tc := range []struct {
		key  string
		want int
		ok   bool
	}{
		{"1-abcdef", 1, true},
		{"42-secret-with-dashes", 42, true},
		{"", 0, false},
		{"-abcdef", 0, false},
		{"abcdef", 0, false},
		{"nope-abcdef", 0, false},
	} {
		got, ok := keyID(Secret(tc.key))
		if ok != tc.ok || got != tc.want {
			t.Errorf("keyID(%q) = %d, %v; want %d, %v", tc.key, got, ok, tc.want, tc.ok)
		}
	}
}

// The one the research doc warns about: expires_at arrives through the same
// ejson codec that wraps auth.me's roles.
func TestTimestampDecodesEveryShapeMiddlewareSends(t *testing.T) {
	want := time.Date(2026, 9, 13, 12, 0, 0, 0, time.UTC)
	for _, raw := range []string{
		`{"$date": 1789300800000}`,
		`1789300800`,
		`"2026-09-13T12:00:00Z"`,
	} {
		var ts timestamp
		if err := json.Unmarshal([]byte(raw), &ts); err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if ts.At == nil || !ts.At.Equal(want) {
			t.Errorf("%s decoded to %v, want %v", raw, ts.At, want)
		}
	}

	var null timestamp
	if err := json.Unmarshal([]byte(`null`), &null); err != nil || null.At != nil {
		t.Errorf("null decoded to %v (err %v); a key with no expiry must stay nil", null.At, err)
	}
}

func TestFetchKeyStatusReadsOurOwnRow(t *testing.T) {
	var gotParams []any
	conn := &fakeConn{
		call: func(_ context.Context, method string, params ...any) (json.RawMessage, error) {
			if method != "api_key.query" {
				return json.RawMessage(`null`), nil
			}
			gotParams = params
			return json.RawMessage(`[{"expires_at": {"$date": 1789300800000}, "revoked": false}]`), nil
		},
	}

	got, err := fetchKeyStatus(context.Background(), conn, configuredTestConfig())
	if err != nil {
		t.Fatalf("fetchKeyStatus: %v", err)
	}
	if got == nil || got.ExpiresAt == nil {
		t.Fatal("expiry was not decoded")
	}
	if got.Revoked {
		t.Error("revoked must follow the row, not default true")
	}

	// The filter is the whole point: api_key.query returns every key the
	// credential can see, so an unfiltered call would warn on someone else's.
	filters, ok := gotParams[0].([]any)
	if !ok || len(filters) != 1 {
		t.Fatalf("params[0] = %#v; want one filter clause", gotParams[0])
	}
	clause, ok := filters[0].([]any)
	if !ok || clause[0] != "id" || clause[1] != "=" || clause[2] != 1 {
		t.Errorf(`filter = %#v; want ["id", "=", 1] from the key prefix`, filters[0])
	}
}

func TestFetchKeyStatusStaysSilentWhenItCannotSay(t *testing.T) {
	empty := &fakeConn{call: func(context.Context, string, ...any) (json.RawMessage, error) {
		return json.RawMessage(`[]`), nil
	}}
	got, err := fetchKeyStatus(context.Background(), empty, configuredTestConfig())
	if err != nil || got != nil {
		t.Errorf("no row: got %v, %v; want nil, nil", got, err)
	}

	// A key that is not <id>-<secret> must not even reach the wire.
	called := false
	unshaped := &fakeConn{call: func(context.Context, string, ...any) (json.RawMessage, error) {
		called = true
		return json.RawMessage(`[]`), nil
	}}
	cfg := configuredTestConfig()
	cfg.Key = Secret("not-an-id-shaped-key")
	if got, err := fetchKeyStatus(context.Background(), unshaped, cfg); got != nil || err != nil || called {
		t.Errorf("unshaped key: got %v, %v, called=%v; want nil, nil, false", got, err, called)
	}
}

func TestFetchKeyStatusClassifiesAMissingMethod(t *testing.T) {
	// 25.04 need not have it, and a key without API_KEY_READ cannot call it.
	conn := &fakeConn{call: func(context.Context, string, ...any) (json.RawMessage, error) {
		return nil, errors.New("some middleware failure")
	}}
	if _, err := fetchKeyStatus(context.Background(), conn, configuredTestConfig()); err == nil {
		t.Fatal("a failed query must return an error, not a nil status")
	}
}

func TestExpiresWithinTreatsNoExpiryAsNoWarning(t *testing.T) {
	now := time.Date(2026, 9, 6, 0, 0, 0, 0, time.UTC)
	soon := now.Add(3 * 24 * time.Hour)
	far := now.Add(90 * 24 * time.Hour)
	week := 7 * 24 * time.Hour

	if (*KeyStatus)(nil).ExpiresWithin(week, now) {
		t.Error("a nil status must not warn")
	}
	if (&KeyStatus{}).ExpiresWithin(week, now) {
		t.Error("a key with no expiry must not warn")
	}
	if !(&KeyStatus{ExpiresAt: &soon}).ExpiresWithin(week, now) {
		t.Error("a key expiring in 3 days must warn a week out")
	}
	if (&KeyStatus{ExpiresAt: &far}).ExpiresWithin(week, now) {
		t.Error("a key expiring in 90 days must not warn")
	}
}

// The whole point of reading it: it has to reach core, which only sees Summary.
func TestSummaryCarriesTheKeyStatus(t *testing.T) {
	at := time.Date(2026, 9, 13, 12, 0, 0, 0, time.UTC)
	summary := Status{State: StateConnected, Key: &KeyStatus{ExpiresAt: &at}}.Summary()
	if summary.Key == nil || summary.Key.ExpiresAt == nil || !summary.Key.ExpiresAt.Equal(at) {
		t.Fatalf("Summary dropped the key status: %+v", summary.Key)
	}
}

// A replaced key must not inherit the old one's expiry.
func TestAdoptClearsAStaleKeyStatus(t *testing.T) {
	at := time.Now().Add(time.Hour)
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	s.adopt(&fakeConn{}, MechPlain, nil, sessionFacts{key: &KeyStatus{ExpiresAt: &at}})
	if s.Status().Key == nil {
		t.Fatal("adopt did not record the key status")
	}
	s.adopt(&fakeConn{}, MechPlain, nil, sessionFacts{})
	if s.Status().Key != nil {
		t.Error("a connection that could not read the expiry must clear the previous one")
	}
}

func TestAPIKeyQuery_Captured(t *testing.T) {
	for _, release := range []string{"25.10", "27"} {
		var rows []apiKeyEntry
		if err := json.Unmarshal(midcltCapture(t, "api-key-query-"+release+".json"), &rows); err != nil {
			t.Fatalf("%s: unmarshal: %v", release, err)
		}
		if len(rows) != 2 || rows[0].ExpiresAt.At != nil || rows[1].ExpiresAt.At == nil {
			t.Fatalf("%s: rows = %+v, want one key without an expiry and one with", release, rows)
		}
		if got := rows[1].ExpiresAt.At.UnixMilli(); got != 1796616058000 {
			t.Errorf("%s: expires_at = %d, want the captured $date", release, got)
		}
	}
}
