package platform

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
)

// The live 25.10.6 shape, from the validation run on #225.
const systemDatasetLive = `{
  "pool": "freenas-boot",
  "pool_set": true,
  "basename": "freenas-boot/.system",
  "path": "/var/db/system",
  "uuid": "3f7b0c2e"
}`

func supervisorOn(t *testing.T, conn Conn) *Supervisor {
	t.Helper()
	s := newTestSupervisor(t, configuredTestConfig(), nil)
	s.adopt(s.config(), conn, MechPlain, nil, sessionFacts{})
	return s
}

func TestSystemDataset_DecodesTheLiveShape(t *testing.T) {
	conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
		if method != "systemdataset.config" {
			t.Errorf("called %s", method)
		}
		return json.RawMessage(systemDatasetLive), nil
	}}

	got, err := supervisorOn(t, conn).SystemDataset(context.Background())
	if err != nil {
		t.Fatalf("SystemDataset: %v", err)
	}
	want := SystemDataset{Pool: "freenas-boot", PoolSet: true, Basename: "freenas-boot/.system", Path: "/var/db/system"}
	if got != want {
		t.Errorf("got %+v, want %+v", got, want)
	}
}

// pool_set false is "landed here by default", and the advisory reads
// differently for it, so it must survive the decode rather than be inferred.
func TestSystemDataset_UnsetPoolSurvivesTheDecode(t *testing.T) {
	conn := &fakeConn{call: func(context.Context, string, ...any) (json.RawMessage, error) {
		return json.RawMessage(`{"pool": "pool2", "pool_set": false, "basename": "pool2/.system"}`), nil
	}}

	got, err := supervisorOn(t, conn).SystemDataset(context.Background())
	if err != nil {
		t.Fatalf("SystemDataset: %v", err)
	}
	if got.Pool != "pool2" || got.PoolSet {
		t.Errorf("got %+v, want pool2 with pool_set false", got)
	}
}

func TestSystemDataset_UnconfiguredTransportDoesNotBlock(t *testing.T) {
	s := newTestSupervisor(t, Config{}, nil)
	if _, err := s.SystemDataset(context.Background()); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("err = %v, want ErrNotConfigured", err)
	}
}

func TestAppsConfig_CallsDockerConfig(t *testing.T) {
	conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
		if method != "docker.config" {
			t.Errorf("called %s", method)
		}
		return json.RawMessage(`{"pool": "pool2", "dataset": "pool2/ix-apps"}`), nil
	}}

	got, err := supervisorOn(t, conn).AppsConfig(context.Background())
	if err != nil {
		t.Fatalf("AppsConfig: %v", err)
	}
	if want := (AppsConfig{Pool: "pool2", Dataset: "pool2/ix-apps"}); got != want {
		t.Errorf("got %+v, want %+v", got, want)
	}
}

func TestAppsConfig_UnconfiguredTransportDoesNotBlock(t *testing.T) {
	s := newTestSupervisor(t, Config{}, nil)
	if _, err := s.AppsConfig(context.Background()); !errors.Is(err, ErrNotConfigured) {
		t.Errorf("err = %v, want ErrNotConfigured", err)
	}
}
