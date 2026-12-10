package jobs

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func capturedJobs(t *testing.T) []json.RawMessage {
	t.Helper()
	return captured(t, "core-get-jobs.json")
}

func captured(t *testing.T, name string) []json.RawMessage {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "midclt", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var rows []json.RawMessage
	if err := json.Unmarshal(body, &rows); err != nil {
		t.Fatalf("decode fixture: %v", err)
	}
	return rows
}

func storeAt(now time.Time) *Store {
	s := NewStore()
	s.now = func() time.Time { return now }
	return s
}

// Captured on the rig: a shell scrub (96), a REST "run now" (98), the cron
// job's scheduled run (105) and the scheduled scrub (108).
func TestApply_CapturedJobs(t *testing.T) {
	s := storeAt(time.UnixMilli(1792038783000))
	for _, row := range capturedJobs(t) {
		s.Apply(row)
	}
	got, ok := s.Since(time.Time{})
	if !ok || len(got) != 4 {
		t.Fatalf("got %d jobs (ok=%v), want all four", len(got), ok)
	}
	byID := map[int]Job{}
	for _, job := range got {
		byID[job.ID] = job
	}
	if j := byID[108]; j.Kind != "scrub" || j.Pool != "pool1" || j.Initiator != nil {
		t.Errorf("scheduled scrub = %+v, want pool1 and no initiator", j)
	}
	if j := byID[98]; j.Kind != "cron" || j.TaskID == nil || *j.TaskID != 2 ||
		j.Initiator == nil || j.Initiator.Type != "LOGIN_PASSWORD" {
		t.Errorf("run-now cron job = %+v, want task 2 started by a password login", j)
	}
	if j := byID[105]; j.Initiator != nil || j.FinishedAt == nil {
		t.Errorf("scheduled cron run = %+v, want no initiator and a finish time", j)
	}
	if j := byID[96]; j.StartedAt.UnixMilli() != 1792038541000 || j.Description != "Scrub of pool 'pool2'" {
		t.Errorf("shell scrub = %+v", j)
	}
}

// Captured on 27.0.0: cron's pool.scrub.run as zpool.scrub.run, running (89)
// and not yet due (104), the boot pool's (118), and the UI's manual scrub (109).
func TestApply_CapturedJobs27(t *testing.T) {
	s := storeAt(time.UnixMilli(1796925850000))
	for _, row := range captured(t, "core-get-jobs-27.json") {
		s.Apply(row)
	}
	got, _ := s.Since(time.Time{})
	pools := map[int]string{}
	for _, job := range got {
		if job.Kind != "scrub" || job.Initiator != nil {
			t.Errorf("job %d = %+v, want a scrub with no initiator", job.ID, job)
		}
		pools[job.ID] = job.Pool
	}
	want := map[int]string{89: "pool1", 104: "pool1", 109: "pool2", 118: "boot-pool"}
	if len(pools) != len(want) {
		t.Fatalf("got pools %v, want %v", pools, want)
	}
	for id, pool := range want {
		if pools[id] != pool {
			t.Errorf("job %d pool = %q, want %q", id, pools[id], pool)
		}
	}
}

const shellScrubAdded = `{"id": 96, "method": "pool.scrub.scrub", "arguments": ["pool2"], "description": "Scrub of pool 'pool2'",
  "state": "RUNNING", "time_started": {"$date": 1792038541000}, "time_finished": null,
  "credentials": {"type": "UNIX_SOCKET", "data": {"username": "root"}}}`

// The live event names root; the same job queried after the midclt session
// closed has credentials: null. The first answer is the true one.
func TestApply_KeepsTheInitiatorAfterMiddlewareDropsIt(t *testing.T) {
	s := storeAt(time.UnixMilli(1792038783000))
	s.Apply(json.RawMessage(shellScrubAdded))
	s.Apply(capturedJobs(t)[0])
	got, _ := s.Since(time.Time{})
	if len(got) != 1 || got[0].Initiator == nil || got[0].Initiator.Type != "UNIX_SOCKET" {
		t.Fatalf("got %+v, want the shell initiator kept", got)
	}
	if got[0].State != "SUCCESS" || got[0].FinishedAt == nil {
		t.Errorf("got %+v, want the later record's state and finish time", got[0])
	}
}

func TestApply_AFinishedJobNeverGoesBackToRunning(t *testing.T) {
	s := storeAt(time.UnixMilli(1792038783000))
	s.Apply(capturedJobs(t)[0])
	s.Apply(json.RawMessage(shellScrubAdded))
	got, _ := s.Since(time.Time{})
	if got[0].State != "SUCCESS" {
		t.Errorf("state = %s, want SUCCESS to survive an out-of-order RUNNING event", got[0].State)
	}
}

func TestApply_IgnoresJobsThatCannotTouchAPool(t *testing.T) {
	s := storeAt(time.Now())
	s.Apply(json.RawMessage(`{"id": 1, "method": "alert.process_alerts", "state": "RUNNING", "time_started": {"$date": 1792038541000}}`))
	if got, ok := s.Since(time.Time{}); ok || len(got) != 0 {
		t.Errorf("got %+v ok=%v, want nothing stored and nothing fed", got, ok)
	}
}

func TestApply_AMiddlewareRestartReusingAnIDIsANewJob(t *testing.T) {
	s := storeAt(time.UnixMilli(1792040000000))
	s.Apply(capturedJobs(t)[0])
	s.Apply(json.RawMessage(`{"id": 96, "method": "cronjob.run", "arguments": [2], "state": "RUNNING", "time_started": {"$date": 1792039999000}}`))
	if got, _ := s.Since(time.Time{}); len(got) != 2 {
		t.Errorf("got %d jobs, want two: ids restart with middlewared", len(got))
	}
}

func TestSince_NothingUntilFedAndThenOnlyTheWindow(t *testing.T) {
	s := storeAt(time.UnixMilli(1792038783000))
	if _, ok := s.Since(time.Time{}); ok {
		t.Fatal("ok before any seed: core would read 'no jobs' from a probe that never asked")
	}
	s.Seeded(nil, time.UnixMilli(1792038783000))
	if got, ok := s.Since(time.Time{}); !ok || len(got) != 0 {
		t.Fatalf("got %v ok=%v, want an empty answer once seeded", got, ok)
	}
	for _, row := range capturedJobs(t) {
		s.Apply(row)
	}
	got, _ := s.Since(time.UnixMilli(1792038700000))
	if len(got) != 2 {
		t.Errorf("got %d jobs, want the two that started after the cutoff", len(got))
	}
}

func TestSeeded_ClosesARunningJobTheSeedNoLongerLists(t *testing.T) {
	s := storeAt(time.UnixMilli(1792040000000))
	running := json.RawMessage(`{"id": 7, "method": "cronjob.run", "arguments": [2], "state": "RUNNING", "time_started": {"$date": 1792039000000}}`)
	other := json.RawMessage(`{"id": 8, "method": "cronjob.run", "arguments": [3], "state": "RUNNING", "time_started": {"$date": 1792039100000}}`)
	late := json.RawMessage(`{"id": 9, "method": "cronjob.run", "arguments": [4], "state": "RUNNING", "time_started": {"$date": 1792040100000}}`)
	for _, row := range []json.RawMessage{running, other, late} {
		s.Apply(row)
	}
	asked := time.UnixMilli(1792040000000)
	s.Seeded([]json.RawMessage{other}, asked)

	got, _ := s.Since(time.Time{})
	byID := map[int]Job{}
	for _, j := range got {
		byID[j.ID] = j
	}
	if j := byID[7]; j.State != Lost || j.FinishedAt == nil || !j.FinishedAt.Equal(asked) {
		t.Errorf("unlisted job = %+v, want LOST and finished when the seed was asked", j)
	}
	if j := byID[8]; j.State != "RUNNING" || j.FinishedAt != nil {
		t.Errorf("listed job = %+v, want still running", j)
	}
	if j := byID[9]; j.State != "RUNNING" {
		t.Errorf("job started after the seed was asked = %+v, want left alone", j)
	}

	s.Apply(running)
	if got, _ := s.Since(time.Time{}); got[0].State != Lost {
		t.Errorf("a late RUNNING event reopened a lost job: %+v", got[0])
	}
}

func TestPrune_DropsFinishedJobsPastRetention(t *testing.T) {
	s := storeAt(time.UnixMilli(1792038783000).Add(DefaultRetain + time.Hour))
	for _, row := range capturedJobs(t) {
		s.Apply(row)
	}
	if got, _ := s.Since(time.Time{}); len(got) > 1 {
		t.Errorf("got %d jobs, want finished ones older than %s pruned", len(got), DefaultRetain)
	}
}

func TestParseTime_AcceptsBothShapesSeen(t *testing.T) {
	for _, raw := range []string{`{"$date": 1792038541000}`, `"2026-10-15 04:29:01+00:00"`, `"2026-10-15T04:29:01Z"`} {
		at, ok := parseTime(json.RawMessage(raw))
		if !ok || at.Unix() != 1792038541 {
			t.Errorf("parseTime(%s) = %v, %v", raw, at, ok)
		}
	}
	if _, ok := parseTime(json.RawMessage(`null`)); ok {
		t.Error("null parsed as a time")
	}
}
