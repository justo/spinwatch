package attachments

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Every dataset middleware answered [ENOENT] for on the rigs is one we skip.
func TestInternalDataset_CoversWhatMiddlewareHides(t *testing.T) {
	for _, release := range []string{"25.10", "27"} {
		body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "midclt", "dataset-attachments-internal-"+release+".json"))
		if err != nil {
			t.Fatalf("read fixture: %v", err)
		}
		var steps []struct {
			Params []string `json:"params"`
			Error  struct {
				Data struct {
					Reason string `json:"reason"`
				} `json:"data"`
			} `json:"error"`
		}
		if err := json.Unmarshal(body, &steps); err != nil {
			t.Fatalf("%s: unmarshal: %v", release, err)
		}
		for _, s := range steps {
			if !strings.HasPrefix(s.Error.Data.Reason, "[ENOENT]") {
				t.Errorf("%s: %s answered %q, want [ENOENT]", release, s.Params[0], s.Error.Data.Reason)
			}
			if !internalDataset(s.Params[0]) {
				t.Errorf("%s: %s is hidden by middleware but would be asked about", release, s.Params[0])
			}
		}
	}
}
