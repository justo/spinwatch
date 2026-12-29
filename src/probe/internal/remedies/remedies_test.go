package remedies

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"os"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

const tag = "SpinWatch:truenas-spindown"

func spindownPlan() Plan {
	cmd := "{ modprobe -r drivetemp; midclt call alert.block_source SMART 4000; }"
	return Plan{
		Remedy:      "truenas-spindown",
		InitScripts: []InitScript{{Command: "modprobe -r drivetemp", When: "POSTINIT", Timeout: 60, Comment: tag + " boot"}},
		CronJobs: []CronJob{
			{Command: cmd, Description: tag + " Mon-Sat", User: "root", Schedule: platform.Cron{Minute: "0", Hour: "*", Dom: "*", Month: "*", Dow: "1-6"}},
			{Command: cmd, Description: tag + " Sunday", User: "root", Schedule: platform.Cron{Minute: "0", Hour: "0,1,4-23", Dom: "*", Month: "*", Dow: "0"}},
		},
		RunAfterApply: []int{0},
	}
}

func request(action string, p Plan, rec Recorded) Request {
	fp, _ := p.Fingerprint()
	return Request{Action: action, Plan: p, Fingerprint: fp, Recorded: rec,
		Credential: Credential{Host: "mynas", Username: "swremedy", Key: "1-secret"}}
}

func runner(f *fakeMiddleware) *Runner {
	r := NewRunner(f.opener(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	r.jobPoll = time.Millisecond
	r.jobWait = 50 * time.Millisecond
	return r
}

func TestWriteAllowlistIsExact(t *testing.T) {
	want := []string{"auth.me", "core.get_jobs", "cronjob.create", "cronjob.delete", "cronjob.query", "cronjob.run",
		"disk.query", "disk.update", "initshutdownscript.create", "initshutdownscript.delete", "initshutdownscript.query"}
	if !slices.Equal(writeAllowlist, want) {
		t.Fatalf("write allowlist changed: %v", writeAllowlist)
	}
	err := session{conn: newFake()}.call(context.Background(), "system.reboot", nil)
	if err == nil {
		t.Fatal("a method off the list was called")
	}
}

func TestFingerprintVectorSharedWithCore(t *testing.T) {
	raw, err := os.ReadFile("testdata/fingerprint.json")
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Plan        Plan   `json:"plan"`
		Canonical   string `json:"canonical"`
		Fingerprint string `json:"fingerprint"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	got, _ := v.Plan.Fingerprint()
	if got != v.Fingerprint {
		t.Fatalf("fingerprint %s, vector says %s", got, v.Fingerprint)
	}
}

func TestValidateRefusesWhatCouldEscapeTheTag(t *testing.T) {
	cases := map[string]func(*Plan){
		"untagged init":         func(p *Plan) { p.InitScripts[0].Comment = "backup prep" },
		"another remedy's":      func(p *Plan) { p.CronJobs[0].Description = "SpinWatch:other hourly" },
		"a longer id":           func(p *Plan) { p.CronJobs[0].Description = tag + "-v2" },
		"a second crontab line": func(p *Plan) { p.CronJobs[0].Command = "true\n* * * * * root evil" },
		"not root":              func(p *Plan) { p.CronJobs[1].User = "admin" },
		"bad when":              func(p *Plan) { p.InitScripts[0].When = "NOW" },
		"space in a field":      func(p *Plan) { p.CronJobs[0].Schedule.Dow = "1 6" },
		"bad run index":         func(p *Plan) { p.RunAfterApply = []int{2} },
		"bad remedy id":         func(p *Plan) { p.Remedy = "../x" },
		"empty":                 func(p *Plan) { p.InitScripts, p.CronJobs, p.RunAfterApply = nil, nil, nil },
	}
	for name, mutate := range cases {
		p := spindownPlan()
		mutate(&p)
		if p.Validate() == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if err := spindownPlan().Validate(); err != nil {
		t.Fatal(err)
	}
}

func TestApplyCreatesTaggedEntriesAndRunsTheFirstCron(t *testing.T) {
	f := newFake()
	res := runner(f).Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	if !res.OK || res.Code != CodeOK {
		t.Fatalf("%+v", res)
	}
	if len(res.InitIDs) != 1 || len(res.CronIDs) != 2 || len(res.Created) != 3 {
		t.Fatalf("%+v", res)
	}
	if len(res.Runs) != 1 || res.Runs[0].CronID != res.CronIDs[0] || res.Runs[0].State != "SUCCESS" {
		t.Fatalf("runs %+v", res.Runs)
	}
	for _, e := range f.crons {
		if !e.Stdout || !e.Stderr || !e.Enabled {
			t.Fatalf("cron output not hidden: %+v", e)
		}
	}
	if !f.closed {
		t.Fatal("session left open")
	}
}

func TestApplyIsIdempotent(t *testing.T) {
	f := newFake()
	r := runner(f)
	first := r.Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	second := r.Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	if !second.OK || len(second.Created) != 0 || len(second.Kept) != 3 {
		t.Fatalf("%+v", second)
	}
	if !slices.Equal(first.CronIDs, second.CronIDs) || !slices.Equal(first.InitIDs, second.InitIDs) {
		t.Fatalf("ids moved: %v %v", first, second)
	}
}

func TestApplyReportsDriftAndChangesNothing(t *testing.T) {
	f := newFake()
	r := runner(f)
	first := r.Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	e := f.crons[first.CronIDs[1]]
	e.Schedule.Hour = "*"
	f.crons[e.ID] = e
	before := len(f.calls)
	res := r.Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	if res.Code != CodeDrift || len(res.Refused) != 1 || res.Refused[0].ID != e.ID {
		t.Fatalf("%+v", res)
	}
	for _, c := range f.calls[before:] {
		if c.method == "cronjob.create" || c.method == "initshutdownscript.create" || c.method == "cronjob.run" {
			t.Fatalf("drift still wrote: %s", c.method)
		}
	}
}

func TestApplyFailingPartWayStillReportsEveryIDThatIsOurs(t *testing.T) {
	f := newFake()
	f.failOn["cronjob.create"] = 2
	res := runner(f).Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	if res.Code != CodePartial || len(res.InitIDs) != 1 || len(res.CronIDs) != 1 {
		t.Fatalf("%+v", res)
	}
}

func TestApplyRecordsAnEntryWhoseCreateReplyWasLost(t *testing.T) {
	f := newFake()
	f.lostReply["cronjob.create"] = 2
	f.lostReply["initshutdownscript.create"] = 1
	res := runner(f).Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	if !res.OK || len(res.InitIDs) != 1 || len(res.CronIDs) != 2 || len(f.crons) != 2 || len(f.inits) != 1 {
		t.Fatalf("an entry the NAS made was not recorded as ours: %+v", res)
	}
}

func TestApplyWaitsOnTheJobNotTheRunCall(t *testing.T) {
	f := newFake()
	f.jobState = "FAILED"
	res := runner(f).Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	if res.Code != CodeRunFailed || len(res.CronIDs) != 2 || res.Runs[0].State != "FAILED" {
		t.Fatalf("%+v", res)
	}
	f = newFake()
	f.jobState = "RUNNING"
	res = runner(f).Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	if res.Code != CodeRunFailed || res.Runs[0].State != "RUNNING" {
		t.Fatalf("a job still running read as done: %+v", res)
	}
}

func TestUndoDeletesOnlyRecordedTaggedEntries(t *testing.T) {
	f := newFake()
	r := runner(f)
	applied := r.Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	// A hand-made tagged entry (not recorded) and a recorded one whose tag was edited away.
	f.crons[900] = existingCron{ID: 900, Description: tag + " by hand", Command: "x", User: "root", Enabled: true}
	edited := f.inits[applied.InitIDs[0]]
	edited.Comment = "mine now"
	f.inits[edited.ID] = edited

	res := r.Run(context.Background(), request("undo", spindownPlan(), Recorded{InitIDs: applied.InitIDs, CronIDs: applied.CronIDs}))
	if !res.OK || len(res.Deleted) != 2 || len(res.Refused) != 1 || res.Refused[0].ID != edited.ID {
		t.Fatalf("%+v", res)
	}
	if _, ok := f.crons[900]; !ok {
		t.Fatal("deleted an unrecorded entry")
	}
	if _, ok := f.inits[edited.ID]; !ok {
		t.Fatal("deleted an untagged entry")
	}
}

func TestUndoTrustsTheReReadNotDelete(t *testing.T) {
	f := newFake()
	r := runner(f)
	applied := r.Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	f.ignoreDelete = true
	res := r.Run(context.Background(), request("undo", spindownPlan(), Recorded{InitIDs: applied.InitIDs, CronIDs: applied.CronIDs}))
	if res.Code != CodeUndoIncomplete || len(res.InitIDs)+len(res.CronIDs) != 3 {
		t.Fatalf("%+v", res)
	}
}

func TestUndoThatCannotConfirmKeepsWhatItDidNotDelete(t *testing.T) {
	f := newFake()
	r := runner(f)
	applied := r.Run(context.Background(), request("apply", spindownPlan(), Recorded{}))
	f.failOn["cronjob.delete"] = 2
	f.failOn["initshutdownscript.query"] = 3 // the confirming re-read (1: apply, 2: undo's read)
	res := r.Run(context.Background(), request("undo", spindownPlan(), Recorded{InitIDs: applied.InitIDs, CronIDs: applied.CronIDs}))
	if res.Code != CodeUndoIncomplete || len(res.InitIDs) != 0 || len(res.CronIDs) != 1 {
		t.Fatalf("%+v", res)
	}
}

func TestUndoOfAlreadyGoneEntriesIsClean(t *testing.T) {
	f := newFake()
	res := runner(f).Run(context.Background(), request("undo", spindownPlan(), Recorded{InitIDs: []int{5}, CronIDs: []int{6, 7}}))
	if !res.OK || f.count("cronjob.delete")+f.count("initshutdownscript.delete") != 0 {
		t.Fatalf("%+v", res)
	}
}

func TestRefusedBeforeAnySession(t *testing.T) {
	f := newFake()
	req := request("apply", spindownPlan(), Recorded{})
	req.Fingerprint = "sha256:00"
	if res := runner(f).Run(context.Background(), req); res.Code != CodeFingerprint {
		t.Fatalf("%+v", res)
	}
	bad := request("apply", spindownPlan(), Recorded{})
	bad.Plan.CronJobs[0].User = "admin"
	if res := runner(f).Run(context.Background(), bad); res.Code != CodeInvalid {
		t.Fatalf("%+v", res)
	}
	if len(f.calls) != 0 {
		t.Fatalf("a refused request reached middleware: %v", f.calls)
	}
}

func TestKeyRolesAndAuth(t *testing.T) {
	f := newFake()
	f.roles = []string{"READONLY_ADMIN", "SYSTEM_CRON_READ"}
	if res := runner(f).Run(context.Background(), request("apply", spindownPlan(), Recorded{})); res.Code != CodeMissingRole {
		t.Fatalf("%+v", res)
	}
	if f.count("cronjob.create") != 0 {
		t.Fatal("wrote without the role")
	}
	f = newFake()
	req := request("apply", spindownPlan(), Recorded{})
	req.Credential.Key = "bad"
	if res := runner(f).Run(context.Background(), req); res.Code != CodeAuthFailed {
		t.Fatalf("%+v", res)
	}
	if res := runner(newFake()).Validate(context.Background(), Credential{Host: "mynas", Username: "u", Key: "k"}); !res.OK {
		t.Fatalf("%+v", res)
	}
}

func TestOneActionAtATime(t *testing.T) {
	f := newFake()
	r := runner(f)
	r.mu.Lock()
	if res := r.Run(context.Background(), request("apply", spindownPlan(), Recorded{})); res.Code != CodeBusy {
		t.Fatalf("%+v", res)
	}
	r.mu.Unlock()
	var wg sync.WaitGroup
	codes := make(chan Code, 8)
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes <- r.Run(context.Background(), request("apply", spindownPlan(), Recorded{})).Code
		}()
	}
	wg.Wait()
	close(codes)
	for c := range codes {
		if c != CodeOK && c != CodeBusy {
			t.Fatalf("concurrent apply: %s", c)
		}
	}
	if len(f.crons) != 2 || len(f.inits) != 1 {
		t.Fatalf("concurrent applies duplicated entries: %d %d", len(f.crons), len(f.inits))
	}
}

func TestRunnerCannotHoldTheKey(t *testing.T) {
	secret := reflect.TypeOf(platform.Secret(""))
	var walk func(reflect.Type, string)
	walk = func(rt reflect.Type, path string) {
		for i := range rt.NumField() {
			f := rt.Field(i)
			if f.Type == secret || f.Type == reflect.TypeOf(Credential{}) || f.Type == reflect.TypeOf(platform.Config{}) {
				t.Errorf("%s.%s can hold a key", path, f.Name)
			}
			if f.Type.Kind() == reflect.Struct {
				walk(f.Type, path+"."+f.Name)
			}
		}
	}
	walk(reflect.TypeOf(Runner{}), "Runner")
	walk(reflect.TypeOf(session{}), "session")
}

// Property: over generated sets of existing entries, no delete or run ever
// names an id that is not both recorded (or just created) and tagged.
func TestNeverTouchesUntaggedOrUnrecordedEntries(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	descs := []string{tag + " Mon-Sat", tag + " Sunday", tag + "-v2 x", "SpinWatch:other y", "backup", ""}
	for iter := range 400 {
		f := newFake()
		for i := range rng.Intn(6) {
			id := 10 + i
			f.crons[id] = existingCron{ID: id, Description: descs[rng.Intn(len(descs))], Command: "x", User: "root", Enabled: rng.Intn(2) == 0, Stdout: true, Stderr: true}
		}
		for i := range rng.Intn(4) {
			id := 40 + i
			f.inits[id] = existingInit{ID: id, Type: "COMMAND", Comment: []string{tag + " boot", "mine", tag + "-v2"}[rng.Intn(3)], Command: "x", When: "POSTINIT", Enabled: true}
		}
		var rec Recorded
		for id := range f.crons {
			if rng.Intn(2) == 0 {
				rec.CronIDs = append(rec.CronIDs, id)
			}
		}
		for id := range f.inits {
			if rng.Intn(2) == 0 {
				rec.InitIDs = append(rec.InitIDs, id)
			}
		}
		taggedNow := func(kind string, id int) bool {
			if kind == "cron" {
				e, ok := f.crons[id]
				return ok && HasTag(e.Description, tag)
			}
			e, ok := f.inits[id]
			return ok && HasTag(e.Comment, tag)
		}
		f.mu.Lock()
		before := map[string]bool{}
		for id := range f.crons {
			before[fmtKey("cron", id)] = taggedNow("cron", id)
		}
		for id := range f.inits {
			before[fmtKey("init", id)] = taggedNow("init", id)
		}
		f.mu.Unlock()

		r := runner(f)
		action := []string{"apply", "undo"}[iter%2]
		r.Run(context.Background(), request(action, spindownPlan(), rec))
		for _, c := range f.calls {
			var kind string
			var list []int
			switch c.method {
			case "cronjob.delete", "cronjob.run":
				kind, list = "cron", rec.CronIDs
			case "initshutdownscript.delete":
				kind, list = "init", rec.InitIDs
			default:
				continue
			}
			id := c.params[0].(int)
			wasTagged, existed := before[fmtKey(kind, id)]
			if existed && !wasTagged {
				t.Fatalf("iter %d %s: %s touched untagged %d", iter, action, c.method, id)
			}
			if existed && c.method != "cronjob.run" && !slices.Contains(list, id) {
				t.Fatalf("iter %d %s: %s touched unrecorded %d", iter, action, c.method, id)
			}
			if action == "undo" && c.method == "cronjob.run" {
				t.Fatalf("undo ran a job")
			}
		}
		for _, c := range f.calls {
			if c.method == "cronjob.create" && !HasTag(c.params[0].(map[string]any)["description"].(string), tag) {
				t.Fatal("created an untagged cron job")
			}
		}
	}
}

func fmtKey(kind string, id int) string { return fmt.Sprintf("%s:%d", kind, id) }
