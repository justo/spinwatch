package server

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/attachments"
)

func TestHandleAttachments_ServesTheSweep(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetAttachments(func() (attachments.Sweep, error) {
		return attachments.Sweep{
			Datasets: []attachments.Fact{{
				Dataset: "pool2/shared",
				Path:    "/mnt/pool2/shared",
				Attachments: []attachments.Attachment{
					{Type: "SMB Share", Service: "cifs", Names: []string{"Shared"}},
				},
			}},
			Swept:   []string{"pool2/shared", "pool2/backups"},
			SweptAt: 1_700_000_000,
		}, nil
	})

	w := doGet(t, srv.Handler(), "/platform/attachments")
	var body attachments.Sweep
	mustDecodeJSON(t, w, &body)
	if len(body.Datasets) != 1 || body.Datasets[0].Dataset != "pool2/shared" {
		t.Fatalf("datasets = %+v, want the one swept dataset", body.Datasets)
	}
	if body.Datasets[0].Attachments[0].Names[0] != "Shared" {
		t.Errorf("attachments = %+v, want the operator's own name", body.Datasets[0].Attachments)
	}
	// A dataset with nothing configured is still covered by the sweep, and core
	// needs to know that to retire its rows without retiring anyone else's.
	if len(body.Swept) != 2 {
		t.Errorf("swept = %v, want every dataset looked at, not only those with findings", body.Swept)
	}
	if body.SweptAt != 1_700_000_000 {
		t.Errorf("swept_at = %d, want when the probe swept, not when it was asked", body.SweptAt)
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
	for _, err := range []error{attachments.ErrPending, attachments.ErrWaiting, attachments.ErrNoSweep} {
		srv := buildServer(defaultOpts())
		srv.SetAttachments(func() (attachments.Sweep, error) { return attachments.Sweep{}, err })

		w := doGet(t, srv.Handler(), "/platform/attachments")
		if w.Code != http.StatusServiceUnavailable || strings.TrimSpace(w.Body.String()) != err.Error() {
			t.Errorf("%v: status = %d, body = %q; want 503 naming which", err, w.Code, w.Body.String())
		}
	}
}

func TestHandleAttachments_NilSweepIsAnEmptyArray(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetAttachments(func() (attachments.Sweep, error) { return attachments.Sweep{}, nil })

	w := doGet(t, srv.Handler(), "/platform/attachments")
	var body map[string]json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body["datasets"]) != "[]" || string(body["swept"]) != "[]" {
		t.Errorf("body = %s, want empty arrays (not null)", w.Body.String())
	}
}
