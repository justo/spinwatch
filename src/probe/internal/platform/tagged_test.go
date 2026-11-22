package platform

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"

	truenas "github.com/truenas/api-client-go"
)

type rpcStep struct {
	Via    string          `json:"via"`
	Method string          `json:"method"`
	Result json.RawMessage `json:"result"`
}

// What the READONLY_ADMIN key itself got back on the rig, per method.
func readonlyAnswers(t *testing.T, release string) map[string]json.RawMessage {
	t.Helper()
	var steps []rpcStep
	if err := json.Unmarshal(midcltCapture(t, "remedy-rpc-"+release+".json"), &steps); err != nil {
		t.Fatalf("decode capture: %v", err)
	}
	out := map[string]json.RawMessage{}
	for _, s := range steps {
		if strings.Contains(s.Via, "READONLY_ADMIN") && strings.HasSuffix(s.Method, ".query") && s.Result != nil {
			out[s.Method] = s.Result
		}
	}
	if out["initshutdownscript.query"] == nil || out["cronjob.query"] == nil {
		t.Fatalf("capture %s lacks a READONLY_ADMIN query of both methods", release)
	}
	out["system.info"] = midcltCapture(t, "system-info-"+release+".json")
	return out
}

type taggedCall struct {
	method string
	params []any
}

func taggedConn(answers map[string]json.RawMessage, errs map[string]error, calls *[]taggedCall) *fakeConn {
	return &fakeConn{call: func(_ context.Context, method string, params ...any) (json.RawMessage, error) {
		if calls != nil {
			*calls = append(*calls, taggedCall{method, params})
		}
		if err, ok := errs[method]; ok {
			return nil, err
		}
		if a, ok := answers[method]; ok {
			return a, nil
		}
		if method == "system.info" {
			return json.RawMessage(`{"version": "25.10.7", "hostname": "mynas"}`), nil
		}
		return json.RawMessage(`[]`), nil
	}}
}

func TestTaggedEntries_DecodesTheCapturedShapes(t *testing.T) {
	versions := map[string]string{"25.04": "25.04.2.6", "25.10": "25.10.7", "27": "27.0.0-RC.1"}
	for _, release := range []string{"25.04", "25.10", "27"} {
		t.Run(release, func(t *testing.T) {
			got, err := supervisorOn(t, taggedConn(readonlyAnswers(t, release), nil, nil)).
				TaggedEntries(context.Background(), "SpinWatch:")
			if err != nil {
				t.Fatalf("TaggedEntries: %v", err)
			}
			if len(got.InitScripts) != 1 {
				t.Fatalf("init scripts = %+v, want the one captured", got.InitScripts)
			}
			script := got.InitScripts[0]
			if script.Type != "COMMAND" || script.When != "POSTINIT" || !script.Enabled || script.Timeout != 60 ||
				script.Command != "modprobe -r drivetemp" || !strings.HasPrefix(script.Comment, "spinwatch:") {
				t.Errorf("init script = %+v", script)
			}
			if len(got.CronJobs) != 2 {
				t.Fatalf("cron jobs = %+v, want the two captured", got.CronJobs)
			}
			for _, job := range got.CronJobs {
				if !job.Enabled || job.User != "root" || !job.StdoutHidden || !job.StderrHidden ||
					!strings.HasPrefix(job.Description, "spinwatch:") || job.Schedule.Minute != "0" {
					t.Errorf("cron job = %+v", job)
				}
			}
			if got.CronJobs[0].Schedule.Dow != "1-6" || got.CronJobs[1].Schedule.Hour != "0,1,4-23" {
				t.Errorf("schedules = %+v / %+v", got.CronJobs[0].Schedule, got.CronJobs[1].Schedule)
			}
			if got.Version != versions[release] {
				t.Errorf("version = %q, want %q", got.Version, versions[release])
			}
		})
	}
}

func TestTaggedEntries_RefusesAnyPrefixThatIsNotOurs(t *testing.T) {
	for _, prefix := range []string{"", "a", "S", "spinwatch:", "SpinWatch", " SpinWatch:", "SpinWatch:" + strings.Repeat("x", 64), "SpinWatch:\n"} {
		var calls []taggedCall
		_, err := supervisorOn(t, taggedConn(nil, nil, &calls)).TaggedEntries(context.Background(), prefix)
		if !errors.Is(err, ErrBadPrefix) {
			t.Errorf("prefix %q: err = %v, want ErrBadPrefix", prefix, err)
		}
		if len(calls) != 0 {
			t.Errorf("prefix %q reached middleware: %+v", prefix, calls)
		}
	}
	if _, err := supervisorOn(t, taggedConn(nil, nil, nil)).TaggedEntries(context.Background(), "SpinWatch:truenas-spindown"); err != nil {
		t.Errorf("a remedy's own tag was refused: %v", err)
	}
}

func TestTaggedEntries_FiltersServerSideOnTheTagField(t *testing.T) {
	var calls []taggedCall
	if _, err := supervisorOn(t, taggedConn(nil, nil, &calls)).TaggedEntries(context.Background(), "SpinWatch:"); err != nil {
		t.Fatalf("TaggedEntries: %v", err)
	}
	want := map[string]any{
		"initshutdownscript.query": [][]any{{"comment", "^", "SpinWatch:"}},
		"cronjob.query":            [][]any{{"description", "^", "SpinWatch:"}},
	}
	seen := 0
	for _, c := range calls {
		if w, ok := want[c.method]; ok {
			seen++
			if len(c.params) != 1 || !reflect.DeepEqual(c.params[0], w) {
				t.Errorf("%s params = %#v, want %#v", c.method, c.params, w)
			}
		}
	}
	if seen != 2 {
		t.Errorf("queried %d of the two methods: %+v", seen, calls)
	}
}

func TestTaggedEntries_NoneFoundIsAnEmptyListNotNull(t *testing.T) {
	got, err := supervisorOn(t, taggedConn(nil, nil, nil)).TaggedEntries(context.Background(), "SpinWatch:")
	if err != nil {
		t.Fatalf("TaggedEntries: %v", err)
	}
	body, _ := json.Marshal(got)
	if !strings.Contains(string(body), `"init_scripts":[]`) || !strings.Contains(string(body), `"cron_jobs":[]`) {
		t.Errorf("body = %s, want both lists present and empty", body)
	}
}

func TestTaggedEntries_ARefusedReadIsAbsentNotEmpty(t *testing.T) {
	denied := &truenas.ClientError{Errno: 13, Reason: "[EACCES] Not authorized"}
	got, err := supervisorOn(t, taggedConn(nil, map[string]error{"initshutdownscript.query": denied}, nil)).
		TaggedEntries(context.Background(), "SpinWatch:")
	if err != nil {
		t.Fatalf("TaggedEntries: %v", err)
	}
	if got.InitScripts != nil {
		t.Errorf("init scripts = %+v, want nil: a refused read is not 'none'", got.InitScripts)
	}
	if got.CronJobs == nil {
		t.Error("cron jobs = nil, want the readable kind still read")
	}
	body, _ := json.Marshal(got)
	if !strings.Contains(string(body), `"init_scripts":null`) {
		t.Errorf("body = %s, want init_scripts null", body)
	}
}

func TestTaggedEntries_AMethodTheServerLacksIsNotAsked(t *testing.T) {
	s := supervisorOn(t, nil)
	var calls []taggedCall
	s.adopt(taggedConn(nil, nil, &calls), MechPlain, map[string]Capability{
		"initshutdownscript.query": CapUnavailable,
		"cronjob.query":            CapAvailable,
	}, sessionFacts{})
	got, err := s.TaggedEntries(context.Background(), "SpinWatch:")
	if err != nil {
		t.Fatalf("TaggedEntries: %v", err)
	}
	for _, c := range calls {
		if c.method == "initshutdownscript.query" {
			t.Error("asked a method core.get_methods said is absent")
		}
	}
	if got.InitScripts != nil || got.CronJobs == nil {
		t.Errorf("got %+v", got)
	}
}

func TestTaggedEntries_AMissingMethodIsLearnedFromTheCall(t *testing.T) {
	missing := &truenas.ClientError{Errno: truenas.ENoMethod, Reason: "Method does not exist"}
	s := supervisorOn(t, taggedConn(nil, map[string]error{"initshutdownscript.query": missing}, nil))
	got, err := s.TaggedEntries(context.Background(), "SpinWatch:")
	if err != nil {
		t.Fatalf("TaggedEntries: %v", err)
	}
	if got.InitScripts != nil {
		t.Errorf("init scripts = %+v, want nil", got.InitScripts)
	}
	if s.Capability("initshutdownscript.query") != CapUnavailable {
		t.Errorf("capability = %s, want unavailable after the call said so", s.Capability("initshutdownscript.query"))
	}
}

func TestTaggedEntries_AnUnreadableReleaseIsOmitted(t *testing.T) {
	denied := &truenas.ClientError{Errno: 13}
	got, err := supervisorOn(t, taggedConn(nil, map[string]error{"system.info": denied}, nil)).
		TaggedEntries(context.Background(), "SpinWatch:")
	if err != nil {
		t.Fatalf("TaggedEntries: %v", err)
	}
	body, _ := json.Marshal(got)
	if got.Version != "" || strings.Contains(string(body), "version") {
		t.Errorf("body = %s, want no version", body)
	}
}

func TestTaggedEntries_ADeadTransportIsAnError(t *testing.T) {
	_, err := supervisorOn(t, taggedConn(nil, map[string]error{"cronjob.query": errors.New("socket closed")}, nil)).
		TaggedEntries(context.Background(), "SpinWatch:")
	assertIs(t, err, ErrUnreachable)
}

func TestTaggedEntries_NoConnectionIsAnError(t *testing.T) {
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	if _, err := s.TaggedEntries(context.Background(), "SpinWatch:"); err == nil {
		t.Fatal("want an error with no connection")
	}
}

func TestTaggedEntries_RefusesABadPrefix(t *testing.T) {
	var calls []taggedCall
	s := supervisorOn(t, taggedConn(nil, nil, &calls))
	for _, prefix := range []string{"", strings.Repeat("x", 65), "Spin\nWatch", "tab\there"} {
		if _, err := s.TaggedEntries(context.Background(), prefix); !errors.Is(err, ErrBadPrefix) {
			t.Errorf("prefix %q: err = %v, want ErrBadPrefix", prefix, err)
		}
	}
	if len(calls) != 0 {
		t.Errorf("made %d calls for a refused prefix", len(calls))
	}
}

func TestTaggedEntries_OnlyAllowlistedReads(t *testing.T) {
	for _, m := range []string{"system.info", "initshutdownscript.query", "cronjob.query"} {
		if !Allowed(m) {
			t.Errorf("%s is not allowlisted", m)
		}
	}
}
