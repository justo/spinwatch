package server

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/attachments"
)

func TestHandleAttachments_ServesTheSweep(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetAttachments(func() ([]attachments.Fact, bool) {
		return []attachments.Fact{{
			Dataset: "pool2/media",
			Path:    "/mnt/pool2/media",
			Attachments: []attachments.Attachment{
				{Type: "SMB Share", Service: "cifs", Names: []string{"Media"}},
			},
		}}, true
	})

	w := doGet(t, srv.Handler(), "/platform/attachments")
	var body struct {
		Datasets []attachments.Fact `json:"datasets"`
	}
	mustDecodeJSON(t, w, &body)
	if len(body.Datasets) != 1 || body.Datasets[0].Dataset != "pool2/media" {
		t.Fatalf("datasets = %+v, want the one swept dataset", body.Datasets)
	}
	if body.Datasets[0].Attachments[0].Names[0] != "Media" {
		t.Errorf("attachments = %+v, want the operator's own name", body.Datasets[0].Attachments)
	}
}

// Core retires on an empty list, so a probe that cannot look must not send one.
func TestHandleAttachments_NoCollectorIs404NotAnEmptyList(t *testing.T) {
	w := doGet(t, buildServer(defaultOpts()).Handler(), "/platform/attachments")
	if w.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", w.Code)
	}
}

// An empty list means "nothing is configured anywhere", which retires rows. A
// collector that has never completed a sweep is not saying that.
func TestHandleAttachments_UnsweptIs503NotAnEmptyList(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetAttachments(func() ([]attachments.Fact, bool) { return nil, false })

	w := doGet(t, srv.Handler(), "/platform/attachments")
	if w.Code != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503", w.Code)
	}
}

func TestHandleAttachments_NilSweepIsAnEmptyArray(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetAttachments(func() ([]attachments.Fact, bool) { return nil, true })

	w := doGet(t, srv.Handler(), "/platform/attachments")
	var body map[string]json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body["datasets"]) != "[]" {
		t.Errorf("datasets = %s, want [] (not null)", body["datasets"])
	}
}
