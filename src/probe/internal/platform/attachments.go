package platform

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
)

// One entry from `pool.dataset.attachments` (#235): a delegate title, its
// middleware service (empty for delegates with none), and the operator's names.
type Attachment struct {
	Type    string   `json:"type"`
	Service string   `json:"service"`
	Names   []string `json:"names"`
}

// Middleware types `attachments` loosely enough that a delegate returning
// objects rather than names is possible, so it is decoded late.
//
// Captured shape (test/hostsim/testdata/midclt): `attachments` are plain
// strings, and a delegate with no service — a snapshot task — sends
// `"service": null`, which is why Service is a pointer here.
type attachmentEntry struct {
	Type        string            `json:"type"`
	Service     *string           `json:"service"`
	Attachments []json.RawMessage `json:"attachments"`
}

// The argument is the dataset *name* (`pool1/foobar`). Middleware resolves it
// as a PoolDataset id, so a mountpoint answers `[ENOENT] PoolDataset
// /mnt/pool1/foobar does not exist` — and since one failed call abandons the
// whole sweep, passing the wrong one costs the entire feature (#235).
func (s *Supervisor) DatasetAttachments(ctx context.Context, dataset string) ([]Attachment, error) {
	var entries []attachmentEntry
	if err := s.Call(ctx, "pool.dataset.attachments", &entries, dataset); err != nil {
		return nil, err
	}
	return decodeAttachments(entries), nil
}

// An entry naming nothing means the service exists but uses nothing here, which
// is not worth reporting as configuration.
func decodeAttachments(entries []attachmentEntry) []Attachment {
	out := make([]Attachment, 0, len(entries))
	for _, entry := range entries {
		names := attachmentNames(entry.Attachments)
		if len(names) == 0 {
			continue
		}
		service := ""
		if entry.Service != nil {
			service = *entry.Service
		}
		out = append(out, Attachment{Type: strings.TrimSpace(entry.Type), Service: service, Names: names})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Type != out[j].Type {
			return out[i].Type < out[j].Type
		}
		return out[i].Service < out[j].Service
	})
	return out
}

// Objects are accepted on their `name` so one unusual delegate costs its own
// entries rather than the whole answer.
func attachmentNames(raw []json.RawMessage) []string {
	names := make([]string, 0, len(raw))
	for _, item := range raw {
		var name string
		if err := json.Unmarshal(item, &name); err != nil {
			var object struct {
				Name string `json:"name"`
			}
			if json.Unmarshal(item, &object) != nil || object.Name == "" {
				continue
			}
			name = object.Name
		}
		if name = strings.TrimSpace(name); name != "" {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}
