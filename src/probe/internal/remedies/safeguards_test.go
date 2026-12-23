package remedies

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

func TestValidateBoundsEveryFieldThatReachesTheNAS(t *testing.T) {
	long := strings.Repeat("x", maxCommand+1)
	cases := map[string]func(*Plan){
		"init command on two lines":  func(p *Plan) { p.InitScripts[0].Command = "true\nfalse" },
		"init command not ASCII":     func(p *Plan) { p.InitScripts[0].Command = "true \u2028" },
		"init command empty":         func(p *Plan) { p.InitScripts[0].Command = "" },
		"init command too long":      func(p *Plan) { p.InitScripts[0].Command = long },
		"init comment on two lines":  func(p *Plan) { p.InitScripts[0].Comment = tag + " a\nb" },
		"init comment too long":      func(p *Plan) { p.InitScripts[0].Comment = tag + " " + long[:maxComment] },
		"init timeout negative":      func(p *Plan) { p.InitScripts[0].Timeout = -1 },
		"init timeout too long":      func(p *Plan) { p.InitScripts[0].Timeout = maxInitTimeout + 1 },
		"cron command with a NUL":    func(p *Plan) { p.CronJobs[0].Command = "true\x00" },
		"cron command with a return": func(p *Plan) { p.CronJobs[0].Command = "true\rfalse" },
		"cron command empty":         func(p *Plan) { p.CronJobs[0].Command = "" },
		"cron command too long":      func(p *Plan) { p.CronJobs[0].Command = long },
		"cron description two lines": func(p *Plan) { p.CronJobs[0].Description = tag + " a\nb" },
		"cron user empty":            func(p *Plan) { p.CronJobs[0].User = "" },
		"schedule on two lines":      func(p *Plan) { p.CronJobs[0].Schedule.Minute = "0\n0" },
		"schedule with a tab":        func(p *Plan) { p.CronJobs[0].Schedule.Hour = "0\t1" },
		"schedule field empty":       func(p *Plan) { p.CronJobs[0].Schedule.Month = "" },
		"run index repeated":         func(p *Plan) { p.RunAfterApply = []int{0, 0} },
		"run index negative":         func(p *Plan) { p.RunAfterApply = []int{-1} },
		"too many entries":           func(p *Plan) { p.CronJobs = slices.Repeat(p.CronJobs, maxEntries) },
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			p := spindownPlan()
			mutate(&p)
			f := newFake()
			// A matching fingerprint, so only the plan's own check can refuse it.
			if res := runner(f).Run(context.Background(), request("apply", p, Recorded{})); res.Code != CodeInvalid {
				t.Errorf("code = %s, want invalid", res.Code)
			}
			if len(f.calls) != 0 {
				t.Errorf("reached middleware: %v", f.calls)
			}
		})
	}
}

// unfiltered answers every query with every row, as a server that ignored or
// misread the filter would.
type unfiltered struct{ *fakeMiddleware }

func (u unfiltered) CallRawContext(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
	switch method {
	case "initshutdownscript.query":
		return u.fakeMiddleware.CallRawContext(ctx, method, []any{[]any{"comment", "^", ""}})
	case "cronjob.query":
		return u.fakeMiddleware.CallRawContext(ctx, method, []any{[]any{"description", "^", ""}})
	}
	return u.fakeMiddleware.CallRawContext(ctx, method, params...)
}

func TestUndoDoesNotTrustTheServersFilter(t *testing.T) {
	f := newFake()
	f.inits[1] = existingInit{ID: 1, Comment: "operator's own"}
	f.inits[2] = existingInit{ID: 2, Comment: tag + " unrecorded"}
	f.inits[3] = existingInit{ID: 3, Comment: tag + " recorded"}
	f.crons[4] = existingCron{ID: 4, Description: "operator's own"}
	f.crons[5] = existingCron{ID: 5, Description: tag + " unrecorded"}
	f.crons[6] = existingCron{ID: 6, Description: tag + " recorded"}
	r := runner(f)
	r.open = func(context.Context, platform.Config) (platform.Conn, error) { return unfiltered{f}, nil }

	r.Run(context.Background(), request("undo", spindownPlan(), Recorded{InitIDs: []int{3}, CronIDs: []int{6}}))
	if got := sortedKeys(f.inits); !slices.Equal(got, []int{1, 2}) {
		t.Errorf("init scripts left = %v, want 1 and 2", got)
	}
	if got := sortedKeys(f.crons); !slices.Equal(got, []int{4, 5}) {
		t.Errorf("cron jobs left = %v, want 4 and 5", got)
	}
}

func TestSessionIsClosedAndWritesNothingWithoutPermission(t *testing.T) {
	writes := func(f *fakeMiddleware) (n int) {
		for _, method := range writeAllowlist {
			if !strings.HasSuffix(method, ".query") && method != "auth.me" && method != "core.get_jobs" {
				n += f.count(method)
			}
		}
		return n
	}
	recorded := Recorded{InitIDs: []int{3}, CronIDs: []int{6}}
	validate := func(r *Runner) Result {
		return r.Validate(context.Background(), Credential{Host: "mynas", Username: "u", Key: "1-secret"})
	}
	action := func(name string) func(*Runner) Result {
		return func(r *Runner) Result { return r.Run(context.Background(), request(name, spindownPlan(), recorded)) }
	}
	for _, tc := range []struct {
		name  string
		setup func(*fakeMiddleware)
		run   func(*Runner) Result
		want  Code
	}{
		{"validate only reads", func(*fakeMiddleware) {}, validate, CodeOK},
		{"validate without the role", func(f *fakeMiddleware) { f.roles = nil }, validate, CodeMissingRole},
		{"apply without the role", func(f *fakeMiddleware) { f.roles = nil }, action("apply"), CodeMissingRole},
		{"undo without the role", func(f *fakeMiddleware) { f.roles = nil }, action("undo"), CodeMissingRole},
		{"privilege unreadable", func(f *fakeMiddleware) { f.failOn["auth.me"] = 1 }, action("undo"), CodeFailed},
		{"existing entries unreadable", func(f *fakeMiddleware) { f.failOn["cronjob.query"] = 1 }, action("apply"), CodeFailed},
		{"recorded entries unreadable", func(f *fakeMiddleware) { f.failOn["cronjob.query"] = 1 }, action("undo"), CodeFailed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFake()
			f.inits[3] = existingInit{ID: 3, Comment: tag}
			f.crons[6] = existingCron{ID: 6, Description: tag}
			tc.setup(f)
			if res := tc.run(runner(f)); res.Code != tc.want {
				t.Errorf("code = %s (%s), want %s", res.Code, res.Message, tc.want)
			}
			if n := writes(f); n != 0 {
				t.Errorf("%d writes: %v", n, f.calls)
			}
			if !f.closed {
				t.Error("the write session was left open")
			}
		})
	}
}

func TestRefusedMethodNeverReachesTheConnection(t *testing.T) {
	f := newFake()
	for _, method := range []string{"cronjob.update", "initshutdownscript.update", "user.create", "", "cronjob.create "} {
		if err := (session{conn: f}).call(context.Background(), method, nil); !errors.Is(err, ErrNotAllowed) {
			t.Errorf("%q: err = %v, want ErrNotAllowed", method, err)
		}
	}
	if len(f.calls) != 0 {
		t.Errorf("calls = %v", f.calls)
	}
}
