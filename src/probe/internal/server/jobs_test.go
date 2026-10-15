package server

import (
	"net/http"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/jobs"
)

func TestHandleJobs_ServesTheWindowAsked(t *testing.T) {
	srv := buildServer(defaultOpts())
	var asked time.Time
	srv.SetJobs(func(since time.Time) ([]jobs.Job, bool) {
		asked = since
		return []jobs.Job{{ID: 7, Method: "pool.scrub.scrub", Kind: "scrub", Pool: "tank", State: "RUNNING"}}, true
	})
	w := doGet(t, srv.Handler(), "/platform/jobs?since=1700000000")
	var body struct{ Jobs []jobs.Job }
	mustDecodeJSON(t, w, &body)
	if len(body.Jobs) != 1 || body.Jobs[0].Pool != "tank" {
		t.Errorf("body = %+v", body)
	}
	if asked.Unix() != 1700000000 {
		t.Errorf("asked since %v", asked)
	}
}

func TestHandleJobs_ContractMatchesTheOtherPlatformRoutes(t *testing.T) {
	if w := doGet(t, buildServer(defaultOpts()).Handler(), "/platform/jobs"); w.Code != http.StatusNotFound {
		t.Errorf("no store: status = %d, want 404", w.Code)
	}
	srv := buildServer(defaultOpts())
	srv.SetJobs(func(time.Time) ([]jobs.Job, bool) { return nil, false })
	if w := doGet(t, srv.Handler(), "/platform/jobs"); w.Code != http.StatusServiceUnavailable {
		t.Errorf("never fed: status = %d, want 503", w.Code)
	}
	if w := doGet(t, srv.Handler(), "/platform/jobs?since=soon"); w.Code != http.StatusBadRequest {
		t.Errorf("bad since: status = %d, want 400", w.Code)
	}
}
