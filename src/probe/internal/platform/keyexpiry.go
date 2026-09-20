package platform

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"time"
)

// KeyStatus is what the NAS says about the credential we are holding, as
// opposed to what it lets us do. Read so an expiry can be warned about a week
// out rather than discovered as a dead app on a Sunday (#243).
type KeyStatus struct {
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	Revoked   bool       `json:"revoked,omitempty"`
}

// ExpiresWithin is false for a key that never expires, so a nil KeyStatus and a
// non-expiring one read the same at every call site.
func (k *KeyStatus) ExpiresWithin(d time.Duration, now time.Time) bool {
	if k == nil || k.ExpiresAt == nil {
		return false
	}
	return k.ExpiresAt.Before(now.Add(d))
}

// keyID reads the `<id>-<secret>` prefix. It is how we find our own row without
// asking the operator for one: api_key.query returns every key the credential
// can see, and only the id tells them apart.
func keyID(key Secret) (int, bool) {
	raw := key.Reveal()
	dash := strings.IndexByte(raw, '-')
	if dash <= 0 {
		return 0, false
	}
	id, err := strconv.Atoi(raw[:dash])
	if err != nil || id < 0 {
		return 0, false
	}
	return id, true
}

// apiKeyEntry decodes the one row we asked for. `expires_at` arrives through
// middleware's ejson codec, so it needs the same treatment as `roles` on
// auth.me — see timestamp.
//
// UNVALIDATED(#279): no api_key.query row has been read off a live NAS. A key
// whose expiry we cannot decode simply never warns — the exact failure #243
// exists to prevent.
type apiKeyEntry struct {
	ExpiresAt timestamp `json:"expires_at"`
	Revoked   bool      `json:"revoked"`
}

// timestamp accepts middleware's `{"$date": <ms>}`, a plain epoch number, an
// RFC 3339 string and null. Only the first is documented; the rest cost four
// lines and mean a codec change downgrades the warning instead of the session.
type timestamp struct{ At *time.Time }

func (t *timestamp) UnmarshalJSON(data []byte) error {
	if string(data) == "null" {
		return nil
	}
	var wrapped struct {
		Date *int64 `json:"$date"`
	}
	if err := json.Unmarshal(data, &wrapped); err == nil && wrapped.Date != nil {
		at := time.UnixMilli(*wrapped.Date).UTC()
		t.At = &at
		return nil
	}
	var epoch int64
	if err := json.Unmarshal(data, &epoch); err == nil {
		at := time.Unix(epoch, 0).UTC()
		t.At = &at
		return nil
	}
	var text string
	if err := json.Unmarshal(data, &text); err != nil {
		return err
	}
	at, err := time.Parse(time.RFC3339, text)
	if err != nil {
		return err
	}
	utc := at.UTC()
	t.At = &utc
	return nil
}

// fetchKeyStatus returns nil, nil when the key is not shaped like one we can
// look up and when the NAS has no row for it — both are "we cannot say", which
// is the same answer as a key that never expires.
func fetchKeyStatus(ctx context.Context, conn Conn, cfg Config) (*KeyStatus, error) {
	id, ok := keyID(cfg.Key)
	if !ok {
		return nil, nil
	}
	raw, err := conn.CallRawContext(ctx, "api_key.query",
		[]any{[]any{"id", "=", id}},
		map[string]any{"select": []string{"expires_at", "revoked"}},
	)
	if err != nil {
		return nil, classify("api_key.query", err)
	}
	var rows []apiKeyEntry
	if err := json.Unmarshal(raw, &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	return &KeyStatus{ExpiresAt: rows[0].ExpiresAt.At, Revoked: rows[0].Revoked}, nil
}
