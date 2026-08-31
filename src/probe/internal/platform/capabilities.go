package platform

import (
	"context"
	"encoding/json"
	"maps"
)

// Capability is what the probe learned about one allowlisted method on the
// server it is connected to. #233 forbids branching on a release string, so
// this is what code branches on instead.
type Capability string

const (
	// CapUnknown means nothing has been observed yet — no connection, or a
	// server too old to enumerate its own methods. Distinct from CapUnavailable
	// because "we did not look" and "it is not there" have different fixes.
	CapUnknown     Capability = "unknown"
	CapAvailable   Capability = "available"
	CapUnavailable Capability = "unavailable"
)

// detectCapabilities enumerates the server's public methods once per
// connection and records which allowlisted ones exist.
//
// core.get_methods without arguments returns public methods only — passing
// "ALL" is what includes private ones, and we never do — so a method missing
// from the result is either newer than this release or private, and both are
// reasons not to call it.
//
// A server that cannot enumerate leaves every entry CapUnknown rather than
// CapUnavailable: absence of evidence is not evidence of absence, and calls
// then correct the map from their own outcomes.
func detectCapabilities(ctx context.Context, conn Conn) (map[string]Capability, error) {
	caps := make(map[string]Capability, len(allowlist))
	for _, m := range allowlist {
		caps[m.Name] = CapUnknown
	}

	raw, err := conn.CallRawContext(ctx, "core.get_methods")
	if err != nil {
		return caps, classify("core.get_methods", err)
	}
	var methods map[string]json.RawMessage
	if err := json.Unmarshal(raw, &methods); err != nil {
		return caps, err
	}
	for name := range caps {
		if _, ok := methods[name]; ok {
			caps[name] = CapAvailable
		} else {
			caps[name] = CapUnavailable
		}
	}
	return caps, nil
}

func cloneCaps(src map[string]Capability) map[string]Capability {
	if src == nil {
		return nil
	}
	return maps.Clone(src)
}
