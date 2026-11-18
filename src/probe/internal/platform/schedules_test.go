package platform

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"

	truenas "github.com/truenas/api-client-go"
)

// Shapes from the TS-25.10.6 api/v25_10_0 models; the path tasks' captured rows
// are pinned by TestScheduledTasks_DecodesTheCapturedPathTasks.
var registryAnswers = map[string]string{
	"system.info": `{"hostname": "mynas", "timezone": "America/Los_Angeles", "uptime_seconds": 1234.5}`,
	"pool.scrub.query": `[
	  {"id": 1, "pool": 2, "pool_name": "tank", "threshold": 35, "description": "", "enabled": true,
	   "schedule": {"minute": "00", "hour": "00", "dom": "*", "month": "*", "dow": "7"}},
	  {"id": 2, "pool": 3, "pool_name": "pool2", "threshold": 35, "description": "", "enabled": false,
	   "schedule": {"minute": "00", "hour": "00", "dom": "*", "month": "*", "dow": "7"}}]`,
	"pool.snapshottask.query": `[
	  {"id": 4, "dataset": "tank/shared", "naming_schema": "auto-%Y-%m-%d_%H-%M", "enabled": true,
	   "schedule": {"minute": "0", "hour": "*", "dom": "*", "month": "*", "dow": "*", "begin": "09:00", "end": "18:00"}}]`,
	"cloudsync.query": `[
	  {"id": 5, "description": "Offsite nightly", "path": "/mnt/tank/shared", "enabled": true,
	   "schedule": {"minute": "30", "hour": "02", "dom": "*", "month": "*", "dow": "*"}}]`,
	"cloud_backup.query": `[]`,
	"rsynctask.query": `[
	  {"id": 6, "desc": "Mirror docs", "path": "/mnt/tank/docs", "enabled": true,
	   "schedule": {"minute": "15", "hour": "*/6", "dom": "*", "month": "*", "dow": "*"}}]`,
	"replication.query": `[
	  {"id": 7, "name": "tank to backup", "direction": "PUSH", "transport": "SSH", "source_datasets": ["tank/shared"], "target_dataset": "backup/shared", "auto": true, "enabled": true,
	   "schedule": null,
	   "periodic_snapshot_tasks": [{"id": 4, "enabled": true, "schedule": {"minute": "0", "hour": "*", "dom": "*", "month": "*", "dow": "*", "begin": "09:00", "end": "18:00"}}]},
	  {"id": 8, "name": "manual", "source_datasets": ["tank/docs"], "auto": false, "enabled": true, "schedule": null,
	   "periodic_snapshot_tasks": []}]`,
	"cronjob.query": `[
	  {"id": 9, "description": "SMART short test", "command": "midclt call disk.smart_test SHORT '[\"*\"]'", "user": "root", "enabled": true,
	   "schedule": {"minute": "00", "hour": "03", "dom": "*", "month": "*", "dow": "1"}}]`,
}

func registryConn(override map[string]error) *fakeConn {
	return &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
		if err, ok := override[method]; ok {
			return nil, err
		}
		return json.RawMessage(registryAnswers[method]), nil
	}}
}

func TestScheduledTasks_ReadsEveryEnabledScheduledTask(t *testing.T) {
	got, err := supervisorOn(t, registryConn(nil)).ScheduledTasks(context.Background())
	if err != nil {
		t.Fatalf("ScheduledTasks: %v", err)
	}
	if got.Timezone != "America/Los_Angeles" {
		t.Errorf("timezone = %q", got.Timezone)
	}
	if len(got.Covered) != len(taskReaders) {
		t.Errorf("covered = %v, want every kind", got.Covered)
	}
	byKind := map[string][]ScheduledTask{}
	for _, task := range got.Tasks {
		byKind[task.Kind] = append(byKind[task.Kind], task)
	}
	if len(byKind[TaskScrub]) != 1 || byKind[TaskScrub][0].Datasets[0] != "tank" {
		t.Errorf("scrubs = %+v, want only the enabled one, keyed by its pool", byKind[TaskScrub])
	}
	if s := byKind[TaskScrub][0]; s.ThresholdDays == nil || *s.ThresholdDays != 35 {
		t.Errorf("scrub threshold = %v, want 35", s.ThresholdDays)
	}
	if snap := byKind[TaskSnapshot]; len(snap) != 1 || snap[0].Schedule.Begin != "09:00" || snap[0].Schedule.End != "18:00" {
		t.Errorf("snapshot = %+v, want its begin/end window kept", snap)
	}
	if cs := byKind[TaskCloudSync]; len(cs) != 1 || cs[0].Name != "Offsite nightly" || cs[0].Paths[0] != "/mnt/tank/shared" {
		t.Errorf("cloud sync = %+v", cs)
	}
	if rs := byKind[TaskRsync]; len(rs) != 1 || rs[0].Name != "Mirror docs" {
		t.Errorf("rsync = %+v, want desc read as the name", rs)
	}
	if cron := byKind[TaskCron]; len(cron) != 1 || cron[0].Command == "" {
		t.Errorf("cron = %+v, want the command kept", cron)
	}
}

func TestScheduledTasks_ReplicationWithoutAScheduleFiresWithItsSnapshotTask(t *testing.T) {
	got, err := supervisorOn(t, registryConn(nil)).ScheduledTasks(context.Background())
	if err != nil {
		t.Fatalf("ScheduledTasks: %v", err)
	}
	var reps []ScheduledTask
	for _, task := range got.Tasks {
		if task.Kind == TaskReplication {
			reps = append(reps, task)
		}
	}
	if len(reps) != 1 {
		t.Fatalf("replications = %+v, want only the automatic one", reps)
	}
	if reps[0].Schedule.Minute != "0" || reps[0].Schedule.Begin != "09:00" {
		t.Errorf("schedule = %+v, want the periodic snapshot task's", reps[0].Schedule)
	}
}

func TestScheduledTasks_AnUnreadableKindIsLeftOutOfCovered(t *testing.T) {
	denied := &truenas.ClientError{Errno: 13}
	got, err := supervisorOn(t, registryConn(map[string]error{"rsynctask.query": denied})).ScheduledTasks(context.Background())
	if err != nil {
		t.Fatalf("ScheduledTasks: %v", err)
	}
	for _, kind := range got.Covered {
		if kind == TaskRsync {
			t.Error("rsync reported covered, so core would retire every stored rsync task")
		}
	}
	if len(got.Covered) != len(taskReaders)-1 {
		t.Errorf("covered = %v, want every other kind still read", got.Covered)
	}
}

func TestScheduledTasks_NoTimezoneIsNoAnswer(t *testing.T) {
	denied := &truenas.ClientError{Errno: 13}
	_, err := supervisorOn(t, registryConn(map[string]error{"system.info": denied})).ScheduledTasks(context.Background())
	if err == nil {
		t.Fatal("want an error: a schedule with no timezone cannot be placed in time")
	}
}

func TestScheduledTasks_ADeadTransportAbandonsTheRead(t *testing.T) {
	_, err := supervisorOn(t, registryConn(map[string]error{"cronjob.query": errors.New("socket closed")})).ScheduledTasks(context.Background())
	if !errors.Is(err, ErrUnreachable) {
		t.Fatalf("err = %v, want ErrUnreachable rather than a registry missing cron", err)
	}
}

// Captured off the rig's 25.10.7 middlewared, with tasks configured for #236.
func TestScheduledTasks_DecodesTheCapturedRegistry(t *testing.T) {
	captured := map[string]string{
		"pool.scrub.query":        string(midcltCapture(t, "pool-scrub-query.json")),
		"pool.snapshottask.query": string(midcltCapture(t, "pool-snapshottask-query.json")),
		"replication.query":       string(midcltCapture(t, "replication-query.json")),
		"cronjob.query":           string(midcltCapture(t, "cronjob-query.json")),
	}
	conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
		if body, ok := captured[method]; ok {
			return json.RawMessage(body), nil
		}
		return json.RawMessage(registryAnswers[method]), nil
	}}
	got, err := supervisorOn(t, conn).ScheduledTasks(context.Background())
	if err != nil {
		t.Fatalf("ScheduledTasks: %v", err)
	}
	byKind := map[string]ScheduledTask{}
	for _, task := range got.Tasks {
		byKind[task.Kind] = task
	}
	if s := byKind[TaskScrub]; len(s.Datasets) != 1 || s.ThresholdDays == nil || s.Schedule.Minute == "" {
		t.Errorf("scrub = %+v", s)
	}
	if s := byKind[TaskSnapshot]; s.Datasets[0] != "pool1/foobar" || s.Schedule.Begin != "00:00" {
		t.Errorf("snapshot = %+v", s)
	}
	rep := byKind[TaskReplication]
	if rep.Name == "" || rep.Schedule != byKind[TaskSnapshot].Schedule {
		t.Errorf("replication = %+v, want it on its snapshot task's schedule", rep)
	}
	if c := byKind[TaskCron]; c.Command == "" || c.Name == "" {
		t.Errorf("cron = %+v", c)
	}
}

// rsync, cloud sync and cloud backup rows as the READONLY_ADMIN key reads them on 25.10.7 and 27.0.0-RC.1 (#323),
// read through ScheduledTasks so each reader's method and name field are pinned with its decode.
func TestScheduledTasks_DecodesTheCapturedPathTasks(t *testing.T) {
	yearly := Cron{Minute: "0", Hour: "0", Dom: "1", Month: "1", Dow: "*"}
	backups := map[string]Cron{
		"25.10": {Minute: "29", Hour: "21", Dom: "*", Month: "*", Dow: "*"},
		"27":    {Minute: "37", Hour: "21", Dom: "*", Month: "*", Dow: "*"},
	}
	for _, release := range []string{"25.10", "27"} {
		captured := map[string]string{
			"rsynctask.query":    string(midcltCapture(t, "rsynctask-query-"+release+".json")),
			"cloudsync.query":    string(midcltCapture(t, "cloudsync-query-"+release+".json")),
			"cloud_backup.query": string(midcltCapture(t, "cloud-backup-query-"+release+".json")),
		}
		conn := &fakeConn{call: func(_ context.Context, method string, _ ...any) (json.RawMessage, error) {
			if body, ok := captured[method]; ok {
				return json.RawMessage(body), nil
			}
			return json.RawMessage(registryAnswers[method]), nil
		}}
		got, err := supervisorOn(t, conn).ScheduledTasks(context.Background())
		if err != nil {
			t.Fatalf("%s: ScheduledTasks: %v", release, err)
		}
		byKind := map[string][]ScheduledTask{}
		for _, task := range got.Tasks {
			byKind[task.Kind] = append(byKind[task.Kind], task)
		}
		for _, want := range []struct {
			kind, name, path string
			schedule         Cron
		}{
			{TaskRsync, "sw-cap rsync", "/mnt/pool1/foobar/data", yearly},
			{TaskCloudSync, "sw-cap cloudsync", "/mnt/pool1/foobar/data", yearly},
			{TaskCloudBackup, "sw323 backup", "/mnt/pool1/foobar", backups[release]},
		} {
			tasks := byKind[want.kind]
			if len(tasks) != 1 || tasks[0].Name != want.name || !slices.Equal(tasks[0].Paths, []string{want.path}) || tasks[0].Schedule != want.schedule {
				t.Errorf("%s %s = %+v, want the captured task with its name, path and schedule", release, want.kind, tasks)
			}
		}
	}
}

func TestDecodeReplications_LocalDatasetsFollowDirectionAndEverySnapshotSchedule(t *testing.T) {
	got, err := decodeReplications(json.RawMessage(`[
	  {"id": 1, "name": "local", "direction": "PUSH", "transport": "LOCAL", "source_datasets": ["pool1/a"], "target_dataset": "pool2/a",
	   "auto": true, "enabled": true, "schedule": null, "periodic_snapshot_tasks": [
	     {"enabled": true, "schedule": {"minute": "0", "hour": "*", "dom": "*", "month": "*", "dow": "*"}},
	     {"enabled": true, "schedule": {"minute": "30", "hour": "2", "dom": "*", "month": "*", "dow": "*"}},
	     {"enabled": false, "schedule": {"minute": "45", "hour": "3", "dom": "*", "month": "*", "dow": "*"}}]},
	  {"id": 2, "name": "pull", "direction": "PULL", "transport": "SSH", "source_datasets": ["remote/x"], "target_dataset": "pool2/x",
	   "auto": true, "enabled": true, "schedule": {"minute": "5", "hour": "*", "dom": "*", "month": "*", "dow": "*"}, "periodic_snapshot_tasks": []}]`))
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("got %d tasks, want two schedules for the local push and one for the pull: %+v", len(got), got)
	}
	if !slices.Equal(got[0].Datasets, []string{"pool1/a", "pool2/a"}) {
		t.Errorf("local push datasets = %v, want source and target", got[0].Datasets)
	}
	if got[0].Schedule.Minute != "0" || got[1].Schedule.Minute != "30" {
		t.Errorf("schedules = %+v, %+v; the disabled snapshot task's must not appear", got[0].Schedule, got[1].Schedule)
	}
	if !slices.Equal(got[2].Datasets, []string{"pool2/x"}) {
		t.Errorf("pull datasets = %v, want only the local target", got[2].Datasets)
	}
}
