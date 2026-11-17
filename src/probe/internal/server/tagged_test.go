package server

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

func TestHandleTagged_PassesThePrefixAndServesTheEntries(t *testing.T) {
	srv := buildServer(defaultOpts())
	var asked string
	srv.SetTagged(func(_ context.Context, prefix string) (platform.TaggedEntries, error) {
		asked = prefix
		return platform.TaggedEntries{
			Version:     "25.10.7",
			InitScripts: []platform.InitScript{{ID: 1, Comment: "SpinWatch:x", When: "POSTINIT", Enabled: true}},
			CronJobs:    nil,
		}, nil
	})
	w := doGet(t, srv.Handler(), "/platform/tagged?prefix=SpinWatch%3A")
	var body map[string]any
	mustDecodeJSON(t, w, &body)
	if asked != "SpinWatch:" {
		t.Errorf("prefix = %q", asked)
	}
	if body["version"] != "25.10.7" || body["cron_jobs"] != nil || len(body["init_scripts"].([]any)) != 1 {
		t.Errorf("body = %+v", body)
	}
	if _, present := body["cron_jobs"]; !present {
		t.Error("cron_jobs absent; a kind that could not be read must be null, not missing")
	}
}

func TestHandleTagged_Contract(t *testing.T) {
	if w := doGet(t, buildServer(defaultOpts()).Handler(), "/platform/tagged?prefix=x"); w.Code != http.StatusNotFound {
		t.Errorf("no reader: status = %d, want 404", w.Code)
	}
	cases := []struct {
		err  error
		want int
	}{
		{platform.ErrBadPrefix, http.StatusBadRequest},
		{platform.ErrUnreachable, http.StatusServiceUnavailable},
		{errors.New("anything else"), http.StatusServiceUnavailable},
	}
	for _, c := range cases {
		srv := buildServer(defaultOpts())
		srv.SetTagged(func(context.Context, string) (platform.TaggedEntries, error) { return platform.TaggedEntries{}, c.err })
		if w := doGet(t, srv.Handler(), "/platform/tagged?prefix=x"); w.Code != c.want {
			t.Errorf("%v: status = %d, want %d", c.err, w.Code, c.want)
		}
	}
}

func TestInfo_DrivetempLoaded(t *testing.T) {
	cases := []struct {
		name   string
		read   func() (bool, error)
		want   any
		absent bool
	}{
		{"loaded", func() (bool, error) { return true, nil }, true, false},
		{"unloaded", func() (bool, error) { return false, nil }, false, false},
		{"unreadable", func() (bool, error) { return false, errors.New("stat failed") }, nil, true},
		{"no sensor", nil, nil, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			srv := buildServer(defaultOpts())
			if c.read != nil {
				srv.SetDrivetemp(c.read)
			}
			var body map[string]any
			mustDecodeJSON(t, doGet(t, srv.Handler(), "/info"), &body)
			got, present := body["drivetemp_loaded"]
			if present == c.absent || (present && got != c.want) {
				t.Errorf("drivetemp_loaded = %v (present %v), want %v (absent %v)", got, present, c.want, c.absent)
			}
		})
	}
}
