package platform

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
)

// Task kinds, as served on GET /platform/schedules and matched on by core.
const (
	TaskScrub       = "scrub"
	TaskSnapshot    = "snapshot"
	TaskCloudSync   = "cloudsync"
	TaskCloudBackup = "cloud_backup"
	TaskRsync       = "rsync"
	TaskReplication = "replication"
	TaskCron        = "cron"
)

// Cron is middleware's CronModel; Begin/End are only set by the TimeCronModel
// kinds (snapshot, replication) and bound the hours a schedule may fire in.
type Cron struct {
	Minute string `json:"minute"`
	Hour   string `json:"hour"`
	Dom    string `json:"dom"`
	Month  string `json:"month"`
	Dow    string `json:"dow"`
	Begin  string `json:"begin,omitempty"`
	End    string `json:"end,omitempty"`
}

// ScheduledTask is one enabled, scheduled entry from a task registry (#236).
// Datasets is set for kinds middleware keys by dataset; Paths for kinds keyed
// by a filesystem path, which the caller resolves against its mount table.
type ScheduledTask struct {
	Kind          string   `json:"kind"`
	ID            int      `json:"id"`
	Name          string   `json:"name"`
	Datasets      []string `json:"datasets"`
	Paths         []string `json:"paths"`
	Command       string   `json:"command,omitempty"`
	ThresholdDays *int     `json:"threshold_days,omitempty"`
	Schedule      Cron     `json:"schedule"`
}

// TaskRegistry carries which kinds were read alongside what they held: core
// retires by absence, and a kind this key cannot read is not one whose tasks
// were all deleted.
type TaskRegistry struct {
	Timezone string          `json:"timezone"`
	Covered  []string        `json:"covered"`
	Tasks    []ScheduledTask `json:"tasks"`
}

type taskReader struct {
	kind   string
	method string
	decode func(json.RawMessage) ([]ScheduledTask, error)
}

var taskReaders = []taskReader{
	{TaskScrub, "pool.scrub.query", decodeScrubs},
	{TaskSnapshot, "pool.snapshottask.query", decodeSnapshotTasks},
	{TaskCloudSync, "cloudsync.query", decodePathTasks(TaskCloudSync, "description")},
	{TaskCloudBackup, "cloud_backup.query", decodePathTasks(TaskCloudBackup, "description")},
	{TaskRsync, "rsynctask.query", decodePathTasks(TaskRsync, "desc")},
	{TaskReplication, "replication.query", decodeReplications},
	{TaskCron, "cronjob.query", decodeCronJobs},
}

// ScheduledTasks reads every task registry. Without a timezone no schedule can
// be placed in time, so that read failing fails the whole answer; one kind
// failing for any reason but a dead transport only drops that kind from Covered.
func (s *Supervisor) ScheduledTasks(ctx context.Context) (TaskRegistry, error) {
	// Only timezone is decoded: system.info also names the host and its serial.
	var info struct {
		Timezone string `json:"timezone"`
	}
	if err := s.Call(ctx, "system.info", &info); err != nil {
		return TaskRegistry{}, err
	}
	if info.Timezone == "" {
		return TaskRegistry{}, errors.New("system.info: no timezone")
	}

	registry := TaskRegistry{Timezone: info.Timezone, Covered: []string{}, Tasks: []ScheduledTask{}}
	for _, reader := range taskReaders {
		var raw json.RawMessage
		if err := s.Call(ctx, reader.method, &raw); err != nil {
			if fatalTransport(err) {
				return TaskRegistry{}, err
			}
			s.log.Debug("platform: task registry not read", "method", reader.method, "err", err)
			continue
		}
		tasks, err := reader.decode(raw)
		if err != nil {
			s.log.Debug("platform: task registry not decoded", "method", reader.method, "err", err)
			continue
		}
		registry.Covered = append(registry.Covered, reader.kind)
		registry.Tasks = append(registry.Tasks, tasks...)
	}
	sort.Slice(registry.Tasks, func(i, j int) bool {
		if registry.Tasks[i].Kind != registry.Tasks[j].Kind {
			return registry.Tasks[i].Kind < registry.Tasks[j].Kind
		}
		return registry.Tasks[i].ID < registry.Tasks[j].ID
	})
	return registry, nil
}

func fatalTransport(err error) bool {
	return errors.Is(err, ErrUnreachable) || errors.Is(err, ErrAuth) || errors.Is(err, ErrNotConfigured) ||
		errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)
}

type scrubEntry struct {
	ID          int    `json:"id"`
	PoolName    string `json:"pool_name"`
	Description string `json:"description"`
	Threshold   *int   `json:"threshold"`
	Schedule    *Cron  `json:"schedule"`
	Enabled     bool   `json:"enabled"`
}

func decodeScrubs(raw json.RawMessage) ([]ScheduledTask, error) {
	var entries []scrubEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, err
	}
	out := []ScheduledTask{}
	for _, e := range entries {
		if !e.Enabled || e.Schedule == nil || e.PoolName == "" {
			continue
		}
		out = append(out, ScheduledTask{
			Kind: TaskScrub, ID: e.ID, Name: strings.TrimSpace(e.Description),
			Datasets: []string{e.PoolName}, Paths: []string{}, ThresholdDays: e.Threshold, Schedule: *e.Schedule,
		})
	}
	return out, nil
}

type snapshotTaskEntry struct {
	ID           int    `json:"id"`
	Dataset      string `json:"dataset"`
	NamingSchema string `json:"naming_schema"`
	Schedule     *Cron  `json:"schedule"`
	Enabled      bool   `json:"enabled"`
}

func decodeSnapshotTasks(raw json.RawMessage) ([]ScheduledTask, error) {
	var entries []snapshotTaskEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, err
	}
	out := []ScheduledTask{}
	for _, e := range entries {
		if !e.Enabled || e.Schedule == nil || e.Dataset == "" {
			continue
		}
		// Snapshot tasks have no description in the UI; the dataset is their name.
		out = append(out, ScheduledTask{
			Kind: TaskSnapshot, ID: e.ID, Name: "",
			Datasets: []string{e.Dataset}, Paths: []string{}, Schedule: *e.Schedule,
		})
	}
	return out, nil
}

// Cloud sync, cloud backup and rsync share a shape and differ only in what the
// description field is called. rsync and cloud sync are captured (testdata/midclt).
// UNVALIDATED(#323): cloud backup is read from the API models; a wrong field name
// silently registers no tasks of that kind.
func decodePathTasks(kind, nameField string) func(json.RawMessage) ([]ScheduledTask, error) {
	return func(raw json.RawMessage) ([]ScheduledTask, error) {
		var entries []map[string]json.RawMessage
		if err := json.Unmarshal(raw, &entries); err != nil {
			return nil, err
		}
		out := []ScheduledTask{}
		for _, e := range entries {
			var id int
			var name, path string
			var enabled bool
			var schedule *Cron
			if err := decodeFields(e, map[string]any{
				"id": &id, nameField: &name, "path": &path, "enabled": &enabled, "schedule": &schedule,
			}); err != nil {
				return nil, fmt.Errorf("%s: %w", kind, err)
			}
			if !enabled || schedule == nil || path == "" {
				continue
			}
			out = append(out, ScheduledTask{
				Kind: kind, ID: id, Name: strings.TrimSpace(name),
				Datasets: []string{}, Paths: []string{path}, Schedule: *schedule,
			})
		}
		return out, nil
	}
}

// A field absent from the entry leaves its zero value; one present with the
// wrong type fails the kind rather than reporting a half-read task.
func decodeFields(entry map[string]json.RawMessage, fields map[string]any) error {
	for name, dst := range fields {
		raw, ok := entry[name]
		if !ok {
			continue
		}
		if err := json.Unmarshal(raw, dst); err != nil {
			return fmt.Errorf("field %s: %w", name, err)
		}
	}
	return nil
}

type replicationEntry struct {
	ID                    int      `json:"id"`
	Name                  string   `json:"name"`
	Direction             string   `json:"direction"`
	Transport             string   `json:"transport"`
	SourceDatasets        []string `json:"source_datasets"`
	TargetDataset         string   `json:"target_dataset"`
	Auto                  bool     `json:"auto"`
	Enabled               bool     `json:"enabled"`
	Schedule              *Cron    `json:"schedule"`
	PeriodicSnapshotTasks []struct {
		Enabled  bool  `json:"enabled"`
		Schedule *Cron `json:"schedule"`
	} `json:"periodic_snapshot_tasks"`
}

// A replication with no schedule of its own runs whenever one of its enabled
// periodic snapshot tasks does, so it is registered once per such schedule.
func decodeReplications(raw json.RawMessage) ([]ScheduledTask, error) {
	var entries []replicationEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, err
	}
	out := []ScheduledTask{}
	for _, e := range entries {
		datasets := localReplicationDatasets(e)
		if !e.Enabled || !e.Auto || len(datasets) == 0 {
			continue
		}
		var schedules []Cron
		if e.Schedule != nil {
			schedules = []Cron{*e.Schedule}
		} else {
			for _, task := range e.PeriodicSnapshotTasks {
				if task.Enabled && task.Schedule != nil && !slices.Contains(schedules, *task.Schedule) {
					schedules = append(schedules, *task.Schedule)
				}
			}
		}
		for _, schedule := range schedules {
			out = append(out, ScheduledTask{
				Kind: TaskReplication, ID: e.ID, Name: strings.TrimSpace(e.Name),
				Datasets: datasets, Paths: []string{}, Schedule: schedule,
			})
		}
	}
	return out, nil
}

// The datasets on this NAS a replication touches: a push reads its sources (and
// writes its target too when LOCAL), a pull writes only its target.
func localReplicationDatasets(e replicationEntry) []string {
	if e.Direction == "PULL" {
		if e.TargetDataset == "" {
			return nil
		}
		return []string{e.TargetDataset}
	}
	datasets := append([]string(nil), e.SourceDatasets...)
	if e.Transport == "LOCAL" && e.TargetDataset != "" {
		datasets = append(datasets, e.TargetDataset)
	}
	return datasets
}

type cronJobEntry struct {
	ID          int    `json:"id"`
	Description string `json:"description"`
	Command     string `json:"command"`
	Schedule    *Cron  `json:"schedule"`
	Enabled     bool   `json:"enabled"`
}

func decodeCronJobs(raw json.RawMessage) ([]ScheduledTask, error) {
	var entries []cronJobEntry
	if err := json.Unmarshal(raw, &entries); err != nil {
		return nil, err
	}
	out := []ScheduledTask{}
	for _, e := range entries {
		if !e.Enabled || e.Schedule == nil || strings.TrimSpace(e.Command) == "" {
			continue
		}
		out = append(out, ScheduledTask{
			Kind: TaskCron, ID: e.ID, Name: strings.TrimSpace(e.Description),
			Datasets: []string{}, Paths: []string{}, Command: e.Command, Schedule: *e.Schedule,
		})
	}
	return out, nil
}
