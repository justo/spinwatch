package remedies

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

// The write allowlist: exactly what apply, undo and the drive settings need, and a test fails if it
// grows. The read-only allowlist in internal/platform is not consulted or changed.
var writeAllowlist = []string{
	"auth.me",
	"core.get_jobs",
	"cronjob.create",
	"cronjob.delete",
	"cronjob.query",
	"cronjob.run",
	"disk.query",
	"disk.update",
	"initshutdownscript.create",
	"initshutdownscript.delete",
	"initshutdownscript.query",
}

var ErrNotAllowed = errors.New("method is not on the remedy write allowlist")

const callTimeout = 30 * time.Second

// session is one action's connection. It never holds the key: login happened
// inside OpenSession, and the Credential it came from goes out of scope with the request.
type session struct{ conn platform.Conn }

func (s session) call(ctx context.Context, method string, out any, params ...any) error {
	if !slices.Contains(writeAllowlist, method) {
		return fmt.Errorf("%w: %s", ErrNotAllowed, method)
	}
	ctx, cancel := context.WithTimeout(ctx, callTimeout)
	defer cancel()
	raw, err := s.conn.CallRawContext(ctx, method, params...)
	if err != nil {
		return platform.Classify(method, err)
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("%s: decode: %w", method, err)
	}
	return nil
}

// existingInit and existingCron are the fields apply compares and undo checks.
type existingInit struct {
	ID      int    `json:"id"`
	Type    string `json:"type"`
	Command string `json:"command"`
	When    string `json:"when"`
	Enabled bool   `json:"enabled"`
	Timeout int    `json:"timeout"`
	Comment string `json:"comment"`
}

type existingCron struct {
	ID          int           `json:"id"`
	Command     string        `json:"command"`
	Description string        `json:"description"`
	User        string        `json:"user"`
	Enabled     bool          `json:"enabled"`
	Stdout      bool          `json:"stdout"`
	Stderr      bool          `json:"stderr"`
	Schedule    platform.Cron `json:"schedule"`
}

func (e existingInit) matches(p InitScript) bool {
	return e.Type == "COMMAND" && e.Enabled && e.Command == p.Command && e.When == p.When &&
		e.Timeout == p.Timeout && e.Comment == p.Comment
}

func sameSchedule(a, b platform.Cron) bool {
	return a.Minute == b.Minute && a.Hour == b.Hour && a.Dom == b.Dom && a.Month == b.Month && a.Dow == b.Dow
}

func (e existingCron) matches(p CronJob) bool {
	return e.Enabled && e.Stdout && e.Stderr && e.Command == p.Command && e.Description == p.Description &&
		e.User == p.User && sameSchedule(e.Schedule, p.Schedule)
}

// tagged queries server-side by prefix, then keeps only exact tag matches, so a
// longer remedy id sharing the prefix is never mistaken for this one.
func (s session) tagged(ctx context.Context, tag string) ([]existingInit, []existingCron, error) {
	var inits []existingInit
	if err := s.call(ctx, "initshutdownscript.query", &inits, []any{[]any{"comment", "^", tag}}); err != nil {
		return nil, nil, err
	}
	var crons []existingCron
	if err := s.call(ctx, "cronjob.query", &crons, []any{[]any{"description", "^", tag}}); err != nil {
		return nil, nil, err
	}
	inits = slices.DeleteFunc(inits, func(e existingInit) bool { return !HasTag(e.Comment, tag) })
	crons = slices.DeleteFunc(crons, func(e existingCron) bool { return !HasTag(e.Description, tag) })
	return inits, crons, nil
}

func (s session) initsByID(ctx context.Context, ids []int) ([]existingInit, error) {
	var out []existingInit
	if len(ids) == 0 {
		return out, nil
	}
	err := s.call(ctx, "initshutdownscript.query", &out, []any{[]any{"id", "in", ids}})
	return out, err
}

func (s session) cronsByID(ctx context.Context, ids []int) ([]existingCron, error) {
	var out []existingCron
	if len(ids) == 0 {
		return out, nil
	}
	err := s.call(ctx, "cronjob.query", &out, []any{[]any{"id", "in", ids}})
	return out, err
}
