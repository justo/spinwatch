package platform

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
)

// Attachment is one entry from `pool.dataset.attachments`: a TrueNAS service or
// task configured against a path, with the names the operator gave it (#235).
//
// This is what the knowledge base structurally cannot know. The KB says what
// `rclone` *is*; an attachment says this path is Cloud Sync task "Offsite
// nightly" on *this* machine.
type Attachment struct {
	// Human title of the delegate, e.g. "SMB Share", "Cloud Sync Task".
	Type string `json:"type"`
	// Middleware service name, e.g. "cifs". Empty for delegates with no service.
	Service string `json:"service"`
	// The operator's own names for the configured things.
	Names []string `json:"names"`
}

// The wire shape. `attachments` is a list of names on every delegate we have
// seen, but middleware types it loosely enough that a delegate returning
// objects is possible, so decoding tolerates both and keeps whatever names it
// can read.
type attachmentEntry struct {
	Type        string            `json:"type"`
	Service     *string           `json:"service"`
	Attachments []json.RawMessage `json:"attachments"`
}

// DatasetAttachments asks what uses this path. `path` is the dataset's
// mountpoint, not its name — the delegates match on filesystem paths.
func (s *Supervisor) DatasetAttachments(ctx context.Context, path string) ([]Attachment, error) {
	var entries []attachmentEntry
	if err := s.Call(ctx, "pool.dataset.attachments", &entries, path); err != nil {
		return nil, err
	}
	return decodeAttachments(entries), nil
}

// decodeAttachments drops entries that name nothing: a delegate with an empty
// attachment list means "this service exists but uses nothing here", which is
// the same as not being configured against the path at all.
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

// attachmentNames reads the names out of whatever shape a delegate returned.
// A bare string is the shape every delegate we have seen uses; an object is
// accepted on its `name` so one unusual delegate cannot blank an entry.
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
