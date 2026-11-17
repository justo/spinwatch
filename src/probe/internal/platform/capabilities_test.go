package platform

import (
	"context"
	"encoding/json"
	"testing"
)

// 25.04 leaves core.get_methods out of its own answer (#279).
func TestDetectCapabilities_AnsweringMarksGetMethodsAvailable(t *testing.T) {
	conn := &fakeConn{call: func(context.Context, string, ...any) (json.RawMessage, error) {
		return json.RawMessage(`{"auth.me": {}, "disk.query": {}}`), nil
	}}
	caps, err := detectCapabilities(context.Background(), conn)
	if err != nil {
		t.Fatalf("detect: %v", err)
	}
	for method, want := range map[string]Capability{
		"core.get_methods":   CapAvailable,
		"disk.query":         CapAvailable,
		"zfs.resource.query": CapUnavailable,
	} {
		if caps[method] != want {
			t.Errorf("%s = %s, want %s", method, caps[method], want)
		}
	}
}
