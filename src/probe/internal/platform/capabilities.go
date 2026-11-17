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
// The answer is a map keyed by method name, filtered to what the key's roles may
// call (testdata/midclt/core-get-methods-names-*). 25.04 omits core.get_methods
// itself, so a successful answer marks it available.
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
	caps["core.get_methods"] = CapAvailable
	return caps, nil
}

func cloneCaps(src map[string]Capability) map[string]Capability {
	if src == nil {
		return nil
	}
	return maps.Clone(src)
}
