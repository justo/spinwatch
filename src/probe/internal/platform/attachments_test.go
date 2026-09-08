package platform

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

func supervisorOn(t *testing.T, conn Conn) *Supervisor {
	t.Helper()
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	s.adopt(conn, MechPlain, nil, nil)
	return s
}

// The delegate shape from dataset_attachments.py: a human title, an optional
// middleware service, and the operator's own names.
const attachmentsLive = `[
  {"type": "SMB Share", "service": "cifs", "attachments": ["Media", "Backups"]},
  {"type": "Cloud Sync Task", "service": "cloudsync", "attachments": ["Offsite nightly"]},
  {"type": "NFS Share", "service": "nfs", "attachments": []}
]`

func TestDatasetAttachments_DecodesDelegatesAndDropsEmptyOnes(t *testing.T) {
	var gotPath string
	conn := &fakeConn{call: func(_ context.Context, method string, params ...any) (json.RawMessage, error) {
		if method != "pool.dataset.attachments" {
			t.Errorf("called %s", method)
		}
		if len(params) == 1 {
			gotPath, _ = params[0].(string)
		}
		return json.RawMessage(attachmentsLive), nil
	}}

	got, err := supervisorOn(t, conn).DatasetAttachments(context.Background(), "/mnt/pool2/media")
	if err != nil {
		t.Fatalf("DatasetAttachments: %v", err)
	}
	if gotPath != "/mnt/pool2/media" {
		t.Errorf("asked about %q, want the mountpoint", gotPath)
	}
	// The NFS delegate names nothing: "this service exists but uses nothing
	// here" is the same as not being configured against the path.
	if len(got) != 2 {
		t.Fatalf("got %+v, want the two delegates that name something", got)
	}
	if got[0].Type != "Cloud Sync Task" || got[0].Names[0] != "Offsite nightly" {
		t.Errorf("first = %+v, want the cloud sync task (sorted by type)", got[0])
	}
	if got[1].Service != "cifs" || len(got[1].Names) != 2 || got[1].Names[0] != "Backups" {
		t.Errorf("second = %+v, want the SMB share with both names sorted", got[1])
	}
}

// A null service is a delegate with no middleware service behind it, not a
// reason to drop the entry — the type and the names still say what uses the path.
func TestDatasetAttachments_NullServiceKeepsTheEntry(t *testing.T) {
	conn := &fakeConn{call: func(context.Context, string, ...any) (json.RawMessage, error) {
		return json.RawMessage(`[{"type": "Periodic Snapshot Task", "service": null, "attachments": ["daily"]}]`), nil
	}}

	got, err := supervisorOn(t, conn).DatasetAttachments(context.Background(), "/mnt/pool2")
	if err != nil {
		t.Fatalf("DatasetAttachments: %v", err)
	}
	if len(got) != 1 || got[0].Service != "" || got[0].Names[0] != "daily" {
		t.Errorf("got %+v, want the entry with a blank service", got)
	}
}

// One delegate returning objects instead of strings must cost that delegate's
// odd entries, never the whole answer.
func TestDatasetAttachments_ObjectShapedNamesAreRead(t *testing.T) {
	conn := &fakeConn{call: func(context.Context, string, ...any) (json.RawMessage, error) {
		return json.RawMessage(`[{"type": "App", "service": "docker", "attachments": [{"name": "immich"}, {}, 7]}]`), nil
	}}

	got, err := supervisorOn(t, conn).DatasetAttachments(context.Background(), "/mnt/pool2")
	if err != nil {
		t.Fatalf("DatasetAttachments: %v", err)
	}
	if len(got) != 1 || len(got[0].Names) != 1 || got[0].Names[0] != "immich" {
		t.Errorf("got %+v, want just the readable name", got)
	}
}

func TestDatasetAttachments_UnconfiguredTransportDoesNotBlock(t *testing.T) {
	s := newTestSupervisor(t, Config{}, nil)
	if _, err := s.DatasetAttachments(context.Background(), "/mnt/pool2"); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("err = %v, want ErrNotConfigured", err)
	}
}
