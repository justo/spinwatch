package remedies

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

// Opener is the Supervisor's OpenSession, injected for tests.
type Opener func(ctx context.Context, cfg platform.Config) (platform.Conn, error)

// Credential is the write key core lends for one request. It lives only on the
// request: Runner has no field that could hold it (runner_test.go checks).
type Credential struct {
	Host          string          `json:"host"`
	Username      string          `json:"username"`
	Key           platform.Secret `json:"api_key"`
	TLSSkipVerify bool            `json:"tls_skip_verify"`
	AuthMechanism string          `json:"auth_mechanism"`
}

func (c Credential) config() platform.Config {
	return platform.Config{Host: c.Host, Username: c.Username, Key: c.Key, TLSSkipVerify: c.TLSSkipVerify,
		Mechanism: platform.Mechanism(c.AuthMechanism)}
}

// Recorded is what core stored from the last apply: the only ids undo or run may touch.
type Recorded struct {
	InitIDs []int `json:"init_ids"`
	CronIDs []int `json:"cron_ids"`
}

type Request struct {
	Action      string     `json:"action"`
	Plan        Plan       `json:"plan"`
	Fingerprint string     `json:"plan_fingerprint"`
	Credential  Credential `json:"credential"`
	Recorded    Recorded   `json:"recorded"`
}

type Code string

const (
	CodeOK             Code = "ok"
	CodeInvalid        Code = "invalid"
	CodeFingerprint    Code = "fingerprint_mismatch"
	CodeBusy           Code = "busy"
	CodeUnreachable    Code = "unreachable"
	CodeAuthFailed     Code = "auth_failed"
	CodeMissingRole    Code = "missing_role"
	CodeDrift          Code = "drift"
	CodePartial        Code = "partial"
	CodeRunFailed      Code = "run_failed"
	CodeUndoIncomplete Code = "undo_incomplete"
	CodeFailed         Code = "failed"
)

type EntryRef struct {
	Kind   string `json:"kind"` // init_script | cron_job
	ID     int    `json:"id"`
	Reason string `json:"reason,omitempty"`
}

type RunResult struct {
	CronID int    `json:"cron_id"`
	JobID  int    `json:"job_id"`
	State  string `json:"state"`
	Error  string `json:"error,omitempty"`
}

// Result always carries the ids that are ours afterwards, success or not, so a
// half-finished apply is still recorded and can be undone.
type Result struct {
	OK      bool        `json:"ok"`
	Code    Code        `json:"code"`
	Message string      `json:"message"`
	InitIDs []int       `json:"init_ids"`
	CronIDs []int       `json:"cron_ids"`
	Created []EntryRef  `json:"created"`
	Kept    []EntryRef  `json:"kept"`
	Deleted []EntryRef  `json:"deleted"`
	Refused []EntryRef  `json:"refused"`
	Runs    []RunResult `json:"runs"`
}

func newResult() Result {
	return Result{InitIDs: []int{}, CronIDs: []int{}, Created: []EntryRef{}, Kept: []EntryRef{}, Deleted: []EntryRef{}, Refused: []EntryRef{}, Runs: []RunResult{}}
}

// Runner runs one action at a time.
type Runner struct {
	open    Opener
	log     *slog.Logger
	mu      sync.Mutex
	jobWait time.Duration
	jobPoll time.Duration
}

func NewRunner(open Opener, log *slog.Logger) *Runner {
	return &Runner{open: open, log: log, jobWait: 60 * time.Second, jobPoll: time.Second}
}

// Full Admin is what the instructions ask for (27 refuses a custom privilege);
// a 25.10 key with System Cron Write alone still works.
const writeRole = "SYSTEM_CRON_WRITE"

func (r *Runner) Run(ctx context.Context, req Request) Result {
	res := newResult()
	if !r.mu.TryLock() {
		return fail(res, CodeBusy, "another remedy action is running")
	}
	defer r.mu.Unlock()

	if req.Action != "apply" && req.Action != "undo" {
		return fail(res, CodeInvalid, fmt.Sprintf("unknown action %q", req.Action))
	}
	if err := req.Plan.Validate(); err != nil {
		return fail(res, CodeInvalid, err.Error())
	}
	fp, err := req.Plan.Fingerprint()
	if err != nil || fp != req.Fingerprint {
		return fail(res, CodeFingerprint, "the plan does not match the one confirmed")
	}

	s, closeFn, failed := r.session(ctx, req.Credential, writeRole, res)
	if failed != nil {
		return *failed
	}
	defer closeFn()

	if req.Action == "apply" {
		res = r.apply(ctx, s, req.Plan, res)
	} else {
		res = r.undo(ctx, s, req.Plan, req.Recorded, res)
	}
	r.log.Info("remedy action", "action", req.Action, "remedy", req.Plan.Remedy, "code", res.Code,
		"init_ids", res.InitIDs, "cron_ids", res.CronIDs)
	return res
}

// Validate is the check before core stores a write key: it logs in and confirms
// the role, then closes. It makes no change.
func (r *Runner) Validate(ctx context.Context, cred Credential) Result {
	res := newResult()
	if !r.mu.TryLock() {
		return fail(res, CodeBusy, "another remedy action is running")
	}
	defer r.mu.Unlock()
	_, closeFn, failed := r.session(ctx, cred, writeRole, res)
	if failed != nil {
		return *failed
	}
	closeFn()
	res.OK, res.Code, res.Message = true, CodeOK, "connected; the key can create and run cron jobs as root"
	return res
}

func (r *Runner) session(ctx context.Context, cred Credential, role string, res Result) (session, func(), *Result) {
	cfg := cred.config()
	conn, err := r.open(ctx, cfg)
	if err != nil {
		out := fail(res, classifyOpen(err), scrubbed(err, cred.Key))
		return session{}, nil, &out
	}
	s := session{conn: conn}
	closeFn := func() { conn.Close() }
	priv, err := platform.SessionPrivilege(ctx, conn)
	if err != nil {
		closeFn()
		out := fail(res, CodeFailed, "could not read what the key may do: "+scrubbed(err, cred.Key))
		return session{}, nil, &out
	}
	if !priv.FullAdmin && !slices.Contains(priv.Roles, role) {
		closeFn()
		out := fail(res, CodeMissingRole, "the key's user is not a Full Admin")
		return session{}, nil, &out
	}
	return s, closeFn, nil
}

func classifyOpen(err error) Code {
	switch {
	case errors.Is(err, platform.ErrAuth):
		return CodeAuthFailed
	case errors.Is(err, platform.ErrNotConfigured):
		return CodeInvalid
	default:
		return CodeUnreachable
	}
}

func scrubbed(err error, key platform.Secret) string { return platform.Scrub(err.Error(), key) }

func fail(res Result, code Code, msg string) Result {
	res.OK, res.Code, res.Message = false, code, msg
	return res
}

func (r *Runner) apply(ctx context.Context, s session, p Plan, res Result) Result {
	inits, crons, err := s.tagged(ctx, p.Tag())
	if err != nil {
		return fail(res, CodeFailed, "could not read the existing entries: "+err.Error())
	}

	keptInit := make([]int, len(p.InitScripts))
	usedInit := map[int]bool{}
	for i, want := range p.InitScripts {
		idx := slices.IndexFunc(inits, func(e existingInit) bool { return !usedInit[e.ID] && e.matches(want) })
		if idx >= 0 {
			keptInit[i], usedInit[inits[idx].ID] = inits[idx].ID, true
		}
	}
	keptCron := make([]int, len(p.CronJobs))
	usedCron := map[int]bool{}
	for i, want := range p.CronJobs {
		idx := slices.IndexFunc(crons, func(e existingCron) bool { return !usedCron[e.ID] && e.matches(want) })
		if idx >= 0 {
			keptCron[i], usedCron[crons[idx].ID] = crons[idx].ID, true
		}
	}

	// Drift is reported, never overwritten: a tagged entry the plan does not
	// account for was edited or made by hand, and replacing it is the operator's call.
	for _, e := range inits {
		if !usedInit[e.ID] {
			res.Refused = append(res.Refused, EntryRef{"init_script", e.ID, "tagged but differs from the plan"})
		}
	}
	for _, e := range crons {
		if !usedCron[e.ID] {
			res.Refused = append(res.Refused, EntryRef{"cron_job", e.ID, "tagged but differs from the plan"})
		}
	}
	if len(res.Refused) > 0 {
		return fail(res, CodeDrift,
			"SpinWatch-tagged entries already exist and differ from the plan, so nothing was changed. "+
				"Remove them in TrueNAS (or follow the do-it-yourself undo) and apply again.")
	}

	// Everything kept is recorded before anything is created, so a create that
	// fails part-way still reports every entry that is ours.
	for _, id := range keptInit {
		if id != 0 {
			res.Kept = append(res.Kept, EntryRef{Kind: "init_script", ID: id})
			res.InitIDs = append(res.InitIDs, id)
		}
	}
	for _, id := range keptCron {
		if id != 0 {
			res.Kept = append(res.Kept, EntryRef{Kind: "cron_job", ID: id})
			res.CronIDs = append(res.CronIDs, id)
		}
	}
	for i, want := range p.InitScripts {
		if keptInit[i] != 0 {
			continue
		}
		var made existingInit
		err := s.call(ctx, "initshutdownscript.create", &made, map[string]any{
			"type": "COMMAND", "command": want.Command, "when": want.When, "timeout": want.Timeout, "comment": want.Comment,
		})
		if err != nil || made.ID == 0 {
			if made.ID = r.lostInit(ctx, s, p.Tag(), want, usedInit); made.ID == 0 {
				return fail(res, CodePartial, fmt.Sprintf("creating init script %d failed: %v", i, err))
			}
		}
		usedInit[made.ID] = true
		res.Created = append(res.Created, EntryRef{Kind: "init_script", ID: made.ID})
		res.InitIDs = append(res.InitIDs, made.ID)
	}
	for i, want := range p.CronJobs {
		if keptCron[i] != 0 {
			continue
		}
		var made existingCron
		err := s.call(ctx, "cronjob.create", &made, map[string]any{
			"command": want.Command, "description": want.Description, "user": want.User,
			"schedule": map[string]string{
				"minute": want.Schedule.Minute, "hour": want.Schedule.Hour, "dom": want.Schedule.Dom,
				"month": want.Schedule.Month, "dow": want.Schedule.Dow,
			},
			"stdout": true, "stderr": true, "enabled": true,
		})
		if err != nil || made.ID == 0 {
			if made.ID = r.lostCron(ctx, s, p.Tag(), want, usedCron); made.ID == 0 {
				return fail(res, CodePartial, fmt.Sprintf("creating cron job %d failed: %v", i, err))
			}
		}
		usedCron[made.ID] = true
		keptCron[i] = made.ID
		res.Created = append(res.Created, EntryRef{Kind: "cron_job", ID: made.ID})
		res.CronIDs = append(res.CronIDs, made.ID)
	}

	for _, i := range p.RunAfterApply {
		run := r.runCron(ctx, s, keptCron[i])
		res.Runs = append(res.Runs, run)
		if run.State != "SUCCESS" {
			return fail(res, CodeRunFailed, fmt.Sprintf("the entries are in place, but running cron job %d ended %s", run.CronID, run.State))
		}
	}
	res.OK, res.Code, res.Message = true, CodeOK, "applied"
	return res
}

// Detached from the action's deadline, which a lost reply has often just hit,
// but short: the server's action timeout leaves room for one per entry.
const lostReplyLookup = 10 * time.Second

// lostInit and lostCron look for an entry a create made although its reply was
// lost, so it is recorded as ours rather than orphaned on the NAS. 0 when none.
func (r *Runner) lostInit(ctx context.Context, s session, tag string, want InitScript, taken map[int]bool) int {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), lostReplyLookup)
	defer cancel()
	inits, _, err := s.tagged(ctx, tag)
	if err != nil {
		return 0
	}
	for _, e := range inits {
		if !taken[e.ID] && e.matches(want) {
			return e.ID
		}
	}
	return 0
}

func (r *Runner) lostCron(ctx context.Context, s session, tag string, want CronJob, taken map[int]bool) int {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), lostReplyLookup)
	defer cancel()
	_, crons, err := s.tagged(ctx, tag)
	if err != nil {
		return 0
	}
	for _, e := range crons {
		if !taken[e.ID] && e.matches(want) {
			return e.ID
		}
	}
	return 0
}

// runCron waits on the job: cronjob.run returns a job id even for a missing
// cron id, and only the job's state says whether it ran (#429).
func (r *Runner) runCron(ctx context.Context, s session, cronID int) RunResult {
	out := RunResult{CronID: cronID}
	if err := s.call(ctx, "cronjob.run", &out.JobID, cronID); err != nil {
		out.State, out.Error = "NOT_STARTED", err.Error()
		return out
	}
	deadline := time.Now().Add(r.jobWait)
	for {
		var jobs []struct {
			State string  `json:"state"`
			Error *string `json:"error"`
		}
		if err := s.call(ctx, "core.get_jobs", &jobs, []any{[]any{"id", "=", out.JobID}}); err == nil && len(jobs) == 1 {
			out.State = jobs[0].State
			if jobs[0].Error != nil {
				out.Error = *jobs[0].Error
			}
			if out.State == "SUCCESS" || out.State == "FAILED" || out.State == "ABORTED" {
				return out
			}
		}
		if time.Now().After(deadline) {
			if out.State == "" {
				out.State = "UNKNOWN"
			}
			out.Error = "still " + out.State + " after " + r.jobWait.String()
			return out
		}
		select {
		case <-ctx.Done():
			out.State, out.Error = "UNKNOWN", ctx.Err().Error()
			return out
		case <-time.After(r.jobPoll):
		}
	}
}

// undo deletes only ids that core recorded and that still carry the tag, then
// re-reads: delete's own answer differs by release for a missing id (#429).
func (r *Runner) undo(ctx context.Context, s session, p Plan, rec Recorded, res Result) Result {
	tag := p.Tag()
	inits, err := s.initsByID(ctx, rec.InitIDs)
	if err != nil {
		return fail(res, CodeFailed, "could not read the recorded init scripts: "+err.Error())
	}
	crons, err := s.cronsByID(ctx, rec.CronIDs)
	if err != nil {
		return fail(res, CodeFailed, "could not read the recorded cron jobs: "+err.Error())
	}

	var errs []string
	for _, e := range inits {
		if !slices.Contains(rec.InitIDs, e.ID) {
			continue
		}
		if !HasTag(e.Comment, tag) {
			res.Refused = append(res.Refused, EntryRef{"init_script", e.ID, "no longer tagged " + tag})
			continue
		}
		if err := s.call(ctx, "initshutdownscript.delete", nil, e.ID); err != nil {
			errs = append(errs, err.Error())
			continue
		}
		res.Deleted = append(res.Deleted, EntryRef{Kind: "init_script", ID: e.ID})
	}
	for _, e := range crons {
		if !slices.Contains(rec.CronIDs, e.ID) {
			continue
		}
		if !HasTag(e.Description, tag) {
			res.Refused = append(res.Refused, EntryRef{"cron_job", e.ID, "no longer tagged " + tag})
			continue
		}
		if err := s.call(ctx, "cronjob.delete", nil, e.ID); err != nil {
			errs = append(errs, err.Error())
			continue
		}
		res.Deleted = append(res.Deleted, EntryRef{Kind: "cron_job", ID: e.ID})
	}

	leftInit, errI := s.initsByID(ctx, rec.InitIDs)
	leftCron, errC := s.cronsByID(ctx, rec.CronIDs)
	if errI != nil || errC != nil {
		// Unconfirmed, so everything recorded and not deleted is still counted as ours.
		res.InitIDs = notDeleted(rec.InitIDs, res.Deleted, "init_script")
		res.CronIDs = notDeleted(rec.CronIDs, res.Deleted, "cron_job")
		return fail(res, CodeUndoIncomplete, "deleted, but could not confirm what is left")
	}
	for _, e := range leftInit {
		if HasTag(e.Comment, tag) {
			res.InitIDs = append(res.InitIDs, e.ID)
		}
	}
	for _, e := range leftCron {
		if HasTag(e.Description, tag) {
			res.CronIDs = append(res.CronIDs, e.ID)
		}
	}
	if len(res.InitIDs)+len(res.CronIDs) > 0 || len(errs) > 0 {
		return fail(res, CodeUndoIncomplete, fmt.Sprintf("%d of SpinWatch's entries are still in place", len(res.InitIDs)+len(res.CronIDs)))
	}
	res.OK, res.Code, res.Message = true, CodeOK, "removed"
	if len(res.Refused) > 0 {
		res.Message = "removed; entries whose tag was edited away were left alone"
	}
	return res
}

func notDeleted(ids []int, deleted []EntryRef, kind string) []int {
	out := []int{}
	for _, id := range ids {
		if !slices.ContainsFunc(deleted, func(d EntryRef) bool { return d.Kind == kind && d.ID == id }) {
			out = append(out, id)
		}
	}
	return out
}
