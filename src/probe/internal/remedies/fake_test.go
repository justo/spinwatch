package remedies

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/justo/spinwatch/src/probe/internal/platform"
	truenas "github.com/truenas/api-client-go"
)

// fakeMiddleware answers in the shapes captured in testdata/midclt/remedy-*.json.
type fakeMiddleware struct {
	mu           sync.Mutex
	roles        []string
	inits        map[int]existingInit
	crons        map[int]existingCron
	nextID       int
	jobState     string
	jobs         map[int]int
	calls        []call
	failOn       map[string]int // method → fail on the nth call (1-based)
	lostReply    map[string]int // method → act on the nth call, then answer an error
	ignoreDelete bool
	closed       bool
	disks        map[string]platform.Disk
}

type call struct {
	method string
	params []any
}

func newFake() *fakeMiddleware {
	return &fakeMiddleware{
		roles: []string{"SYSTEM_CRON_READ", "SYSTEM_CRON_WRITE"},
		inits: map[int]existingInit{}, crons: map[int]existingCron{}, nextID: 100,
		jobState: "SUCCESS", jobs: map[int]int{}, failOn: map[string]int{}, lostReply: map[string]int{},
	}
}

func (f *fakeMiddleware) opener() Opener {
	return func(ctx context.Context, cfg platform.Config) (platform.Conn, error) {
		if cfg.Key.Reveal() == "bad" {
			return nil, fmt.Errorf("%w: rejected", platform.ErrAuth)
		}
		return f, nil
	}
}

func (f *fakeMiddleware) count(method string) int {
	n := 0
	for _, c := range f.calls {
		if c.method == method {
			n++
		}
	}
	return n
}

func mustJSON(v any) json.RawMessage { b, _ := json.Marshal(v); return b }

func filterArgs(params []any) (string, string, any) {
	f := params[0].([]any)[0].([]any)
	return f[0].(string), f[1].(string), f[2]
}

func ids(v any) []int {
	switch x := v.(type) {
	case []int:
		return x
	case int:
		return []int{x}
	}
	return nil
}

func (f *fakeMiddleware) CallRawContext(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, call{method, params})
	if n, ok := f.failOn[method]; ok && f.count(method) == n {
		return nil, errors.New("[EINVAL] data: Invalid params")
	}
	if n, ok := f.lostReply[method]; ok && f.count(method) == n {
		if _, err := f.answer(method, params...); err != nil {
			return nil, err
		}
		return nil, context.DeadlineExceeded
	}
	return f.answer(method, params...)
}

func (f *fakeMiddleware) answer(method string, params ...any) (json.RawMessage, error) {
	switch method {
	case "auth.me":
		return mustJSON(map[string]any{"pw_name": "swremedy", "privilege": map[string]any{"roles": map[string]any{"$set": f.roles}}}), nil
	case "disk.query":
		_, _, id := filterArgs(params)
		out := []platform.Disk{}
		if d, ok := f.disks[id.(string)]; ok {
			out = append(out, d)
		}
		return mustJSON(out), nil
	case "disk.update":
		d := f.disks[params[0].(string)]
		raw := mustJSON(params[1])
		if err := json.Unmarshal(raw, &d); err != nil {
			return nil, err
		}
		f.disks[params[0].(string)] = d
		return mustJSON(d), nil
	case "initshutdownscript.query":
		field, op, val := filterArgs(params)
		out := []existingInit{}
		for _, id := range sortedKeys(f.inits) {
			e := f.inits[id]
			if (field == "comment" && op == "^" && strings.HasPrefix(e.Comment, val.(string))) ||
				(field == "id" && op == "in" && slices.Contains(ids(val), e.ID)) {
				out = append(out, e)
			}
		}
		return mustJSON(out), nil
	case "cronjob.query":
		field, op, val := filterArgs(params)
		out := []existingCron{}
		for _, id := range sortedKeys(f.crons) {
			e := f.crons[id]
			if (field == "description" && op == "^" && strings.HasPrefix(e.Description, val.(string))) ||
				(field == "id" && op == "in" && slices.Contains(ids(val), e.ID)) {
				out = append(out, e)
			}
		}
		return mustJSON(out), nil
	case "initshutdownscript.create":
		m := params[0].(map[string]any)
		f.nextID++
		e := existingInit{ID: f.nextID, Type: m["type"].(string), Command: m["command"].(string), When: m["when"].(string),
			Timeout: m["timeout"].(int), Comment: m["comment"].(string), Enabled: true}
		f.inits[e.ID] = e
		return mustJSON(e), nil
	case "cronjob.create":
		m := params[0].(map[string]any)
		sch := m["schedule"].(map[string]string)
		f.nextID++
		e := existingCron{ID: f.nextID, Command: m["command"].(string), Description: m["description"].(string), User: m["user"].(string),
			Enabled: true, Stdout: true, Stderr: true,
			Schedule: platform.Cron{Minute: sch["minute"], Hour: sch["hour"], Dom: sch["dom"], Month: sch["month"], Dow: sch["dow"]}}
		f.crons[e.ID] = e
		return mustJSON(e), nil
	case "initshutdownscript.delete":
		if !f.ignoreDelete {
			delete(f.inits, params[0].(int))
		}
		return mustJSON(true), nil
	case "cronjob.delete":
		if !f.ignoreDelete {
			delete(f.crons, params[0].(int))
		}
		return mustJSON(true), nil
	case "cronjob.run":
		f.nextID++
		f.jobs[f.nextID] = params[0].(int)
		return mustJSON(f.nextID), nil
	case "core.get_jobs":
		_, _, val := filterArgs(params)
		id := val.(int)
		cron := f.jobs[id]
		state, errText := f.jobState, any(nil)
		if _, ok := f.crons[cron]; !ok {
			state, errText = "FAILED", fmt.Sprintf("[ENOENT] None: CronJob %d does not exist", cron)
		}
		return mustJSON([]map[string]any{{"id": id, "method": "cronjob.run", "arguments": []int{cron}, "state": state, "error": errText}}), nil
	}
	return nil, errors.New("fake: unexpected method " + method)
}

func sortedKeys[V any](m map[int]V) []int {
	out := make([]int, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

func (f *fakeMiddleware) PingContext(context.Context) (string, error)                  { return "pong", nil }
func (f *fakeMiddleware) LoginWithAPIKey(string, string, *truenas.APIKeyOptions) error { return nil }
func (f *fakeMiddleware) Subscribe(string, truenas.EventCallback, *truenas.SubscribeOptions) (*truenas.Subscription, error) {
	return nil, errors.New("fake: no subscriptions")
}
func (f *fakeMiddleware) Close() error { f.closed = true; return nil }
