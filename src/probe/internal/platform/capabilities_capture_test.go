package platform

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDetectCapabilities_Captured(t *testing.T) {
	for _, release := range []string{"25.04", "25.10", "27"} {
		t.Run(release, func(t *testing.T) {
			body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "midclt", "core-get-methods-names-"+release+".txt"))
			if err != nil {
				t.Fatalf("read fixture: %v", err)
			}
			listed := map[string]struct{}{}
			for _, name := range strings.Fields(string(body)) {
				listed[name] = struct{}{}
			}
			answer, _ := json.Marshal(listed)
			conn := &fakeConn{call: func(context.Context, string, ...any) (json.RawMessage, error) { return answer, nil }}

			caps, err := detectCapabilities(context.Background(), conn)
			if err != nil {
				t.Fatalf("detect: %v", err)
			}
			for _, method := range allowlist {
				want := CapAvailable
				if release == "25.04" && method.Name == "zfs.resource.query" {
					want = CapUnavailable
				}
				if caps[method.Name] != want {
					t.Errorf("%s = %s, want %s", method.Name, caps[method.Name], want)
				}
			}
		})
	}
}
