package platform

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"testing"
)

// A guess at the shape, not a capture (#279): it stays a literal here until one lands.
const appQueryGuess = `[
  {"name": "immich", "active_workloads": {"container_details": [
    {"id": "aaaa", "service_name": "server", "image": "ghcr.io/immich-app/immich-server:v1", "state": "running"},
    {"id": "bbbb", "service_name": "machine-learning", "image": "ghcr.io/immich-app/immich-machine-learning:v1", "state": "running"}
  ]}},
  {"name": "stopped-app", "active_workloads": {"container_details": []}}
]`

func TestAppContainers_FlattensEveryAppsContainers(t *testing.T) {
	conn := &fakeConn{call: func(_ context.Context, method string, params ...any) (json.RawMessage, error) {
		if method != "app.query" {
			t.Errorf("called %s", method)
		}
		if len(params) != 2 || !reflect.DeepEqual(params[1], appQueryOptions) {
			t.Errorf("params = %v, want the select that keeps the answer small", params)
		}
		return json.RawMessage(appQueryGuess), nil
	}}

	got, err := supervisorOn(t, conn).AppContainers(context.Background())
	if err != nil {
		t.Fatalf("AppContainers: %v", err)
	}
	want := []AppContainer{
		{ID: "aaaa", App: "immich", Service: "server", Image: "ghcr.io/immich-app/immich-server:v1"},
		{ID: "bbbb", App: "immich", Service: "machine-learning", Image: "ghcr.io/immich-app/immich-machine-learning:v1"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %+v, want %+v", got, want)
	}
}

func TestAppContainers_UnconfiguredTransportDoesNotBlock(t *testing.T) {
	s := newTestSupervisor(t, Config{}, nil)
	if _, err := s.AppContainers(context.Background()); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("err = %v, want ErrNotConfigured", err)
	}
}
