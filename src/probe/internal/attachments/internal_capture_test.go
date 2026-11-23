package attachments

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Every dataset middleware answered [ENOENT] for on the rigs is one we skip, and
// one it answered is one we ask about, bar one known overreach.
func TestInternalDataset_CoversWhatMiddlewareHides(t *testing.T) {
	// 25.04 filters `/ix-applications/`, hiding only the children, so its root answers there.
	// Skipped anyway: 25.10 and 27 hide it, and asking would warn every sweep on them.
	overreach := map[string]bool{"dataset-attachments-ix-applications-25.04 pool1/ix-applications": true}
	var fixtures []string
	for _, release := range []string{"25.10", "27"} {
		fixtures = append(fixtures, "dataset-attachments-internal-"+release, "dataset-attachments-ix-applications-"+release)
	}
	fixtures = append(fixtures, "dataset-attachments-ix-applications-25.04")
	for _, release := range fixtures {
		body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "midclt", release+".json"))
		if err != nil {
			t.Fatalf("read fixture: %v", err)
		}
		var steps []struct {
			Params []string        `json:"params"`
			Result json.RawMessage `json:"result"`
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
			if s.Result != nil {
				if internalDataset(s.Params[0]) && !overreach[release+" "+s.Params[0]] {
					t.Errorf("%s: %s answered but would be skipped", release, s.Params[0])
				}
				continue
			}
			if !strings.HasPrefix(s.Error.Data.Reason, "[ENOENT]") {
				t.Errorf("%s: %s answered %q, want [ENOENT]", release, s.Params[0], s.Error.Data.Reason)
			}
			if !internalDataset(s.Params[0]) {
				t.Errorf("%s: %s is hidden by middleware but would be asked about", release, s.Params[0])
			}
		}
	}
}
