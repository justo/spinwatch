package schedules

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

func testLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func mounts() map[string]string {
	return map[string]string{
		"/mnt/tank":        "tank",
		"/mnt/tank/shared": "tank/shared",
	}
}

func registryWith(tasks ...platform.ScheduledTask) platform.TaskRegistry {
	return platform.TaskRegistry{Timezone: "UTC", Covered: []string{platform.TaskCloudSync}, Tasks: tasks}
}

func TestRegistry_ResolvesPathsToTheDeepestDataset(t *testing.T) {
	task := platform.ScheduledTask{Kind: platform.TaskCloudSync, ID: 1, Paths: []string{"/mnt/tank/shared/photos"}}
	c := NewCollector(mounts, func(context.Context) (platform.TaskRegistry, error) { return registryWith(task), nil }, testLog())

	got, ok := c.Registry()
	if !ok {
		t.Fatal("no registry")
	}
	if ds := got.Tasks[0].Datasets; len(ds) != 1 || ds[0] != "tank/shared" {
		t.Errorf("datasets = %v, want tank/shared, not its parent", ds)
	}
}

func TestRegistry_APathOnNoMountedDatasetStaysUnresolved(t *testing.T) {
	task := platform.ScheduledTask{Kind: platform.TaskRsync, ID: 1, Paths: []string{"/mnt/tanker/docs"}}
	c := NewCollector(mounts, func(context.Context) (platform.TaskRegistry, error) { return registryWith(task), nil }, testLog())

	got, _ := c.Registry()
	if len(got.Tasks[0].Datasets) != 0 {
		t.Errorf("datasets = %v, want none: /mnt/tanker is not under /mnt/tank", got.Tasks[0].Datasets)
	}
}

func TestRegistry_AFailedRefreshKeepsServingTheLastGoodAnswer(t *testing.T) {
	fail := false
	now := time.Unix(1_000_000, 0)
	c := NewCollector(mounts, func(context.Context) (platform.TaskRegistry, error) {
		if fail {
			return platform.TaskRegistry{}, errors.New("middlewared restarting")
		}
		return registryWith(platform.ScheduledTask{Kind: platform.TaskCloudSync, ID: 1}), nil
	}, testLog())
	c.now = func() time.Time { return now }

	if _, ok := c.Registry(); !ok {
		t.Fatal("first read failed")
	}
	fail = true
	now = now.Add(DefaultTTL)
	got, ok := c.Registry()
	if !ok || len(got.Tasks) != 1 {
		t.Errorf("got %+v ok=%v, want the cached registry while middlewared restarts", got, ok)
	}
}

func TestRegistry_NothingToServeUntilARead(t *testing.T) {
	c := NewCollector(mounts, func(context.Context) (platform.TaskRegistry, error) {
		return platform.TaskRegistry{}, errors.New("no key")
	}, testLog())
	if _, ok := c.Registry(); ok {
		t.Error("ok with no read ever succeeding; core would retire every stored task on it")
	}
}

func TestRegistry_ResolutionWithoutAMountTableIsRetriedSoon(t *testing.T) {
	now := time.Unix(1_000_000, 0)
	var table map[string]string
	task := platform.ScheduledTask{Kind: platform.TaskCloudSync, ID: 1, Paths: []string{"/mnt/tank/shared/photos"}}
	c := NewCollector(func() map[string]string { return table },
		func(context.Context) (platform.TaskRegistry, error) { return registryWith(task), nil }, testLog())
	c.now = func() time.Time { return now }

	if got, _ := c.Registry(); len(got.Tasks[0].Datasets) != 0 {
		t.Fatalf("datasets = %v with no mount table", got.Tasks[0].Datasets)
	}
	table = mounts()
	now = now.Add(retryFloor)
	if got, _ := c.Registry(); len(got.Tasks[0].Datasets) != 1 {
		t.Fatalf("datasets = %v, want the task resolved once the table landed, well inside the TTL", got.Tasks[0].Datasets)
	}
	now = now.Add(retryFloor)
	table = nil
	if got, _ := c.Registry(); len(got.Tasks[0].Datasets) != 1 {
		t.Fatal("a resolved registry was not kept for its full TTL")
	}
}
