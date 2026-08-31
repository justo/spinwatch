// Package platform is the probe's connection to TrueNAS' own API.
//
// Everything in the platform-integration epic (#224) that is not a host binary
// goes through here. SpinWatch talks to `middlewared` over its versioned
// JSON-RPC 2.0 API — the same interface `midclt` and the web UI use — at
// `wss://<host>/api/current`, authenticated with a TrueNAS API key scoped to
// READONLY_ADMIN (#242). The credential is required, not optional: once #241
// removes blkid, `disk.query` is the only drive discovery there is.
//
// # Why not the Unix socket
//
// It would need no credential at all, but `/var/run/middleware` is on
// `truenas/apps`' restricted-path blocklist, so a catalog app cannot mount it
// (#44), and a uid-0 socket session is `full_privilege`, non-revocable,
// non-expiring and attributed to "root" in the audit log. READONLY_ADMIN is
// every `_READ` role and structurally cannot mutate.
//
// # Three ways a call is kept read-only
//
//   - The credential. READONLY_ADMIN cannot reach a `.create`/`.update`/`.delete`.
//   - The allowlist. Call refuses any method not in allowlist.go, so a
//     mis-scoped key cannot be exercised by our own code, and the permitted set
//     is reviewable in one file (see Allowed).
//   - The session. Connect sends `core.set_options` with `private_methods:
//     false`, so middlewared rejects a private method on this session before it
//     runs. Private methods are refused on the network path anyway (they are
//     rejected for uid 33, which is every call through nginx), and are slated to
//     be prohibited outright.
//
// # Reconnect
//
// `middlewared` restarts on every system update, so a dropped connection is a
// normal event, not a fault. The upstream client dials once and exposes no
// Done() to select on, so Supervisor owns the redial: periodic Ping as the
// health check, then reconnect, re-authenticate, re-seed and re-subscribe with
// backoff. A transient failure never discards a working configuration.
//
// # Never on the wake path's critical section
//
// Call never waits for a connection. With no credential, no connection or a
// rejected one it returns ErrNotConfigured, ErrUnreachable or ErrAuth
// immediately, so a slow or restarting `middlewared` degrades attribution and
// can never delay or drop a wake record. Startup discovery is the deliberate
// exception — it genuinely depends on the API now.
package platform

import "time"

// State is what the probe can currently do with the platform API. Unreachable
// and Unauthenticated have opposite remedies — one is a transient reconnect,
// the other sends the operator to setup (#243) — so they are never collapsed.
type State string

const (
	// StateDisabled means no credential is configured. Not an error: it is the
	// pre-setup state, and #243's setup page is the way out of it.
	StateDisabled State = "disabled"
	// StateConnecting means a dial or login is in flight, or the first one has
	// not been attempted yet.
	StateConnecting State = "connecting"
	StateConnected  State = "connected"
	// StateUnreachable means the connection failed or dropped. Retried forever.
	StateUnreachable State = "unreachable"
	// StateUnauthenticated means middlewared answered and rejected the
	// credential. Still retried, slowly, so a re-issued key applies without a
	// restart — but the remedy is a new key, not waiting.
	StateUnauthenticated State = "unauthenticated"
)

// Status is the platform block on /diagnostics. It is built from Config and
// must never carry the key itself; Config.Key is a Secret, and Status has no
// field it could land in.
type Status struct {
	State State `json:"state"`
	// URI and Username identify the credential without disclosing it, which is
	// what makes "wrong user" diagnosable from a support bundle.
	URI           string     `json:"uri,omitempty"`
	Username      string     `json:"username,omitempty"`
	KeyConfigured bool       `json:"key_configured"`
	TLSSkipVerify bool       `json:"tls_skip_verify"`
	Mechanism     Mechanism  `json:"auth_mechanism,omitempty"`
	LastError     string     `json:"last_error,omitempty"`
	LastConnected *time.Time `json:"last_connected,omitempty"`
	Attempts      int        `json:"reconnect_attempts"`
	// Capabilities is what this server was observed to support, keyed by
	// allowlisted method name. Absent until a connection has been made.
	Capabilities map[string]Capability `json:"capabilities,omitempty"`
}

// Summary is the platform block on /info: the verdict without the detail, the
// same split preflight uses between /info's compat verdict and /diagnostics'
// full report. LastError is deliberately absent — it can carry a hostname.
type Summary struct {
	State         State     `json:"state"`
	KeyConfigured bool      `json:"key_configured"`
	Mechanism     Mechanism `json:"auth_mechanism,omitempty"`
	// Capabilities are the allowlisted methods this server was observed to
	// support. A caller branches on this, never on a release string.
	Capabilities []string `json:"capabilities"`
}

// Summary reduces a Status to what /info carries.
func (s Status) Summary() Summary {
	sum := Summary{
		State:         s.State,
		KeyConfigured: s.KeyConfigured,
		Mechanism:     s.Mechanism,
		Capabilities:  []string{},
	}
	for _, m := range Methods() {
		if s.Capabilities[m.Name] == CapAvailable {
			sum.Capabilities = append(sum.Capabilities, m.Name)
		}
	}
	return sum
}
