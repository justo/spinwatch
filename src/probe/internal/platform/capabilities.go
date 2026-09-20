package platform

import (
	"context"
	"encoding/json"
	"maps"
)

// Capability is what code branches on instead of a release string (#233).
// CapUnknown ("did not look") is deliberately not CapUnavailable ("not there").
type Capability string

const (
	CapUnknown     Capability = "unknown"
	CapAvailable   Capability = "available"
	CapUnavailable Capability = "unavailable"
)

// detectCapabilities enumerates the server's methods once per connection.
// core.get_methods returns public methods only unless passed "ALL", which we
// never do. A server that cannot enumerate leaves every entry CapUnknown, and
// calls correct the map from their own outcomes.
//
// UNVALIDATED(#279): that core.get_methods answers with a map keyed by method
// name has not been confirmed on either supported train. A different shape
// marks every capability unavailable and switches the features off quietly.
func detectCapabilities(ctx context.Context, conn Conn) (map[string]Capability, error) {
	caps := make(map[string]Capability, len(allowlist))
	for _, method := range allowlist {
		caps[method.Name] = CapUnknown
	}

	raw, err := conn.CallRawContext(ctx, "core.get_methods")
	if err != nil {
		return caps, classify("core.get_methods", err)
	}
	var serverMethods map[string]json.RawMessage
	if err := json.Unmarshal(raw, &serverMethods); err != nil {
		return caps, err
	}
	for name := range caps {
		if _, present := serverMethods[name]; present {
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
