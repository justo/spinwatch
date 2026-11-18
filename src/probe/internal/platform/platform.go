// Package platform connects the probe to TrueNAS' middleware API over
// JSON-RPC 2.0, authenticated with a READONLY_ADMIN-scoped API key (#242).
// Everything in #224 that is not a host binary goes through Supervisor.Call.
//
// Design notes — read-only enforcement, reconnect, and why Call never blocks —
// are in the internal/platform row of src/probe/AGENTS.md.
package platform

import "time"

// State is what the probe can currently do with the platform API.
// StateUnreachable and StateUnauthenticated have opposite remedies — one is a
// transient reconnect, the other sends the operator to setup (#243).
type State string

const (
	StateDisabled        State = "disabled" // no credential; the pre-setup state, not an error
	StateConnecting      State = "connecting"
	StateConnected       State = "connected"
	StateUnreachable     State = "unreachable"
	StateUnauthenticated State = "unauthenticated"
)

// Status is the platform block on /diagnostics. It has no field the API key
// could land in; Config.Key is a Secret and is never copied here.
type Status struct {
	State         State                 `json:"state"`
	URI           string                `json:"uri,omitempty"`
	Username      string                `json:"username,omitempty"`
	KeyConfigured bool                  `json:"key_configured"`
	TLSSkipVerify bool                  `json:"tls_skip_verify"`
	Mechanism     Mechanism             `json:"auth_mechanism,omitempty"`
	LastError     string                `json:"last_error,omitempty"`
	LastConnected *time.Time            `json:"last_connected,omitempty"`
	Attempts      int                   `json:"reconnect_attempts"`
	Capabilities  map[string]Capability `json:"capabilities,omitempty"`
	Privilege     *Privilege            `json:"privilege,omitempty"`
	Key           *KeyStatus            `json:"key,omitempty"`
}

// Summary is the platform block on /info. LastError and URI are absent because
// they can name a host.
type Summary struct {
	State         State      `json:"state"`
	KeyConfigured bool       `json:"key_configured"`
	Mechanism     Mechanism  `json:"auth_mechanism,omitempty"`
	Capabilities  []string   `json:"capabilities"`
	Privilege     *Privilege `json:"privilege,omitempty"`
	// An expiry timestamp identifies nothing about the host, so unlike URI and
	// LastError it is safe on /info.
	Key *KeyStatus `json:"key,omitempty"`
}

func (s Status) Summary() Summary {
	summary := Summary{
		State:         s.State,
		KeyConfigured: s.KeyConfigured,
		Mechanism:     s.Mechanism,
		Capabilities:  []string{},
		Privilege:     s.Privilege,
		Key:           s.Key,
	}
	for _, method := range Methods() {
		if s.Capabilities[method.Name] == CapAvailable {
			summary.Capabilities = append(summary.Capabilities, method.Name)
		}
	}
	return summary
}
