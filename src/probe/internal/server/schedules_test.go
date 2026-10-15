package server

import (
	"net/http"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

func TestHandleSchedules_ServesTheRegistry(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetSchedules(func() (platform.TaskRegistry, bool) {
		return platform.TaskRegistry{
			Timezone: "Europe/Berlin",
			Covered:  []string{platform.TaskScrub},
			Tasks:    []platform.ScheduledTask{{Kind: platform.TaskScrub, ID: 1, Datasets: []string{"tank"}}},
		}, true
	})

	w := doGet(t, srv.Handler(), "/platform/schedules")
	var body platform.TaskRegistry
	mustDecodeJSON(t, w, &body)
	if body.Timezone != "Europe/Berlin" || len(body.Tasks) != 1 || body.Covered[0] != platform.TaskScrub {
		t.Errorf("body = %+v", body)
	}
}

func TestHandleSchedules_NoCollectorIs404AndUnreadIs503(t *testing.T) {
	if w := doGet(t, buildServer(defaultOpts()).Handler(), "/platform/schedules"); w.Code != http.StatusNotFound {
		t.Errorf("no collector: status = %d, want 404", w.Code)
	}
	srv := buildServer(defaultOpts())
	srv.SetSchedules(func() (platform.TaskRegistry, bool) { return platform.TaskRegistry{}, false })
	if w := doGet(t, srv.Handler(), "/platform/schedules"); w.Code != http.StatusServiceUnavailable {
		t.Errorf("never read: status = %d, want 503", w.Code)
	}
}
