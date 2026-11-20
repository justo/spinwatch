// Package jobs keeps the middleware jobs that can touch a pool — scrubs and the
// task runners — with who started each one (#237). See the row in
// src/probe/AGENTS.md.
package jobs

import (
	"encoding/json"
	"sort"
	"strings"
	"sync"
	"time"
)

// Methods are the jobs worth keeping, each naming its task kind. A scheduled
// scrub arrives as pool.scrub.scrub: cron calls pool.scrub.run, which is not a
// job and starts this one internally.
var Methods = map[string]string{
	"pool.scrub.scrub":      "scrub",
	"pool.snapshottask.run": "snapshot",
	"replication.run":       "replication",
	"cloudsync.sync":        "cloudsync",
	"cloud_backup.sync":     "cloud_backup",
	"rsynctask.run":         "rsync",
	"cronjob.run":           "cron",
}

func MethodNames() []string {
	names := make([]string, 0, len(Methods))
	for name := range Methods {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// Initiator is the credential type middleware recorded for a job. Nil means
// middleware started it itself, which for these methods is a schedule firing.
// The username is deliberately not kept: nothing shows it (#237).
type Initiator struct {
	Type string `json:"type"`
}

// Job is deliberately narrow: no arguments, logs or progress text, which can
// carry command lines and file names. Target is the pool for a scrub and the
// task id for everything else.
type Job struct {
	ID          int        `json:"id"`
	Method      string     `json:"method"`
	Kind        string     `json:"kind"`
	Pool        string     `json:"pool,omitempty"`
	TaskID      *int       `json:"task_id,omitempty"`
	Description string     `json:"description,omitempty"`
	State       string     `json:"state"`
	StartedAt   time.Time  `json:"started_at"`
	FinishedAt  *time.Time `json:"finished_at,omitempty"`
	Initiator   *Initiator `json:"initiator"`
}

type key struct {
	id      int
	started int64
}

type Store struct {
	retain time.Duration
	now    func() time.Time

	mu   sync.Mutex
	jobs map[key]*Job
	fed  bool
}

const DefaultRetain = 6 * time.Hour

func NewStore() *Store {
	return &Store{retain: DefaultRetain, now: time.Now, jobs: map[key]*Job{}}
}

type record struct {
	ID          int               `json:"id"`
	Method      string            `json:"method"`
	Arguments   []json.RawMessage `json:"arguments"`
	Description *string           `json:"description"`
	State       string            `json:"state"`
	TimeStarted json.RawMessage   `json:"time_started"`
	TimeFinish  json.RawMessage   `json:"time_finished"`
	Credentials *struct {
		Type string `json:"type"`
	} `json:"credentials"`
}

var terminal = map[string]bool{"SUCCESS": true, "FAILED": true, "ABORTED": true, Lost: true}

// Apply merges one job record, from the seed or an event. Events can arrive out
// of order, so a finished job never goes back to running, and credentials are
// never cleared once seen: middleware drops them when the caller's session
// closes, which for a midclt call is before the job ends.
func (s *Store) Apply(raw json.RawMessage) {
	var r record
	if json.Unmarshal(raw, &r) != nil {
		return
	}
	kind, ok := Methods[r.Method]
	if !ok {
		return
	}
	started, ok := parseTime(r.TimeStarted)
	if !ok {
		return
	}
	incoming := Job{
		ID: r.ID, Method: r.Method, Kind: kind, State: r.State, StartedAt: started,
	}
	if r.Description != nil {
		incoming.Description = strings.TrimSpace(*r.Description)
	}
	if finished, ok := parseTime(r.TimeFinish); ok {
		incoming.FinishedAt = &finished
	}
	if r.Credentials != nil && r.Credentials.Type != "" {
		incoming.Initiator = &Initiator{Type: r.Credentials.Type}
	}
	target(&incoming, r.Arguments)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.fed = true
	k := key{id: r.ID, started: started.Unix()}
	existing, seen := s.jobs[k]
	if !seen {
		s.jobs[k] = &incoming
		s.prune()
		return
	}
	if !terminal[existing.State] || terminal[incoming.State] {
		existing.State = incoming.State
	}
	if incoming.FinishedAt != nil {
		existing.FinishedAt = incoming.FinishedAt
	}
	if existing.Initiator == nil {
		existing.Initiator = incoming.Initiator
	}
	if incoming.Description != "" {
		existing.Description = incoming.Description
	}
}

func target(job *Job, args []json.RawMessage) {
	if len(args) == 0 {
		return
	}
	if job.Kind == "scrub" {
		var pool string
		if json.Unmarshal(args[0], &pool) == nil {
			job.Pool = pool
		}
		return
	}
	var id int
	if json.Unmarshal(args[0], &id) == nil {
		job.TaskID = &id
	}
}

// prune drops finished jobs past the retention window; core keeps its own copy.
func (s *Store) prune() {
	cutoff := s.now().Add(-s.retain)
	for k, job := range s.jobs {
		if job.FinishedAt != nil && job.FinishedAt.Before(cutoff) {
			delete(s.jobs, k)
		}
	}
}

// Since returns jobs still running or that started or finished at or after
// since, oldest first. The bool is false until anything has been fed, so a
// probe whose subscription never came up answers 503, not "no jobs".
func (s *Store) Since(since time.Time) ([]Job, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.fed {
		return nil, false
	}
	out := []Job{}
	for _, job := range s.jobs {
		if job.FinishedAt == nil || !job.FinishedAt.Before(since) || !job.StartedAt.Before(since) {
			copied := *job
			if job.Initiator != nil {
				initiator := *job.Initiator
				copied.Initiator = &initiator
			}
			out = append(out, copied)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAt.Before(out[j].StartedAt) })
	return out, true
}

// Lost is the state of a job a seed stopped listing while it still read as
// running: its finishing event was missed, or middlewared restarted under it.
const Lost = "LOST"

// Seeded records a seed, which is an answer even when it found no jobs, and
// closes every unfinished job that started before it was asked and that it does
// not list. Left open, core would treat such a job as covering all later activity.
func (s *Store) Seeded(rows []json.RawMessage, asked time.Time) {
	listed := map[key]bool{}
	for _, raw := range rows {
		var r record
		if json.Unmarshal(raw, &r) != nil {
			continue
		}
		if started, ok := parseTime(r.TimeStarted); ok {
			listed[key{id: r.ID, started: started.Unix()}] = true
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.fed = true
	for k, job := range s.jobs {
		if job.FinishedAt != nil || terminal[job.State] || listed[k] || !job.StartedAt.Before(asked) {
			continue
		}
		closed := asked
		job.State = Lost
		job.FinishedAt = &closed
	}
}

// Middleware sends ejson {"$date": ms} over the API; the event stream has also
// been seen as "2006-01-02 15:04:05+00:00".
func parseTime(raw json.RawMessage) (time.Time, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return time.Time{}, false
	}
	var wrapped struct {
		Date *int64 `json:"$date"`
	}
	if json.Unmarshal(raw, &wrapped) == nil && wrapped.Date != nil {
		return time.UnixMilli(*wrapped.Date).UTC(), true
	}
	var text string
	if json.Unmarshal(raw, &text) != nil {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339, "2006-01-02 15:04:05Z07:00", "2006-01-02 15:04:05.999999Z07:00"} {
		if at, err := time.Parse(layout, text); err == nil {
			return at.UTC(), true
		}
	}
	return time.Time{}, false
}
