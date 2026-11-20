package platform

import (
	"context"
	"encoding/json"
	"slices"
	"testing"
	"time"
)

func TestWatchJobs_SeedsFromTheCapturedHistoryAndSubscribes(t *testing.T) {
	var filter any
	conn := &fakeConn{call: func(_ context.Context, method string, params ...any) (json.RawMessage, error) {
		if method != "core.get_jobs" {
			t.Errorf("called %s", method)
		}
		if len(params) > 0 {
			filter = params[0]
		}
		return json.RawMessage(midcltCapture(t, "core-get-jobs.json")), nil
	}}
	var applied int
	seeded := false
	err := supervisorOn(t, conn).WatchJobs(context.Background(), []string{"pool.scrub.scrub", "cronjob.run"},
		func(json.RawMessage) { applied++ }, func([]json.RawMessage, time.Time) { seeded = true })
	if err != nil {
		t.Fatalf("WatchJobs: %v", err)
	}
	if applied != 4 || !seeded {
		t.Errorf("applied %d, seeded %v; want the four captured jobs and the seed reported", applied, seeded)
	}
	if !slices.Contains(conn.subs, "core.get_jobs") {
		t.Errorf("subscriptions = %v, want core.get_jobs", conn.subs)
	}
	got, _ := json.Marshal(filter)
	if string(got) != `[["method","in",["pool.scrub.scrub","cronjob.run"]]]` {
		t.Errorf("filter = %s, want the method list", got)
	}
}
