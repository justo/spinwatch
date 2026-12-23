package iocapture

import (
	"slices"
	"strings"
	"testing"
	"time"
	"unsafe"

	"github.com/justo/spinwatch/src/probe/internal/attribution"
	"github.com/justo/spinwatch/src/probe/internal/ebpf"
)

type instanceAttributor struct {
	read   func(pid int, ticks uint64, comm string, cgroup uint64, command, container bool) attribution.InstanceMetadata
	name   func(string) string
	info   func(string) attribution.ContainerInfo
	groups func() map[uint64]attribution.ContainerCgroup
}

func (a instanceAttributor) ReadInstance(pid int, ticks uint64, comm string, cgroup uint64, command, container bool) attribution.InstanceMetadata {
	return a.read(pid, ticks, comm, cgroup, command, container)
}

func (a instanceAttributor) Container(id string) attribution.ContainerInfo {
	if a.info != nil {
		return a.info(id)
	}
	return attribution.ContainerInfo{Name: a.name(id)}
}

func (a instanceAttributor) ContainerCgroups() map[uint64]attribution.ContainerCgroup {
	if a.groups == nil {
		return nil
	}
	return a.groups()
}

func TestProcessRowsUseEventIdentityAndExecLifetime(t *testing.T) {
	at := time.UnixMilli(5000)
	id := ebpf.Process{TGID: 21, StartBoot: 1234567890123456789, Comm: "worker", CgroupID: 9007199254740999}
	other := id
	other.StartBoot++
	kernel := ebpf.Process{TGID: 22, Comm: "z_rd_int", KernelThread: true}
	lookups := 0
	p := processCache{attributor: instanceAttributor{read: func(pid int, ticks uint64, comm string, cgroupID uint64, command, container bool) attribution.InstanceMetadata {
		lookups++
		if pid != int(id.TGID) || ticks != id.StartTicks() || comm != id.Comm || cgroupID != id.CgroupID {
			t.Fatalf("unexpected process lookup %d, %d, %s", pid, ticks, comm)
		}
		return attribution.InstanceMetadata{ContainerID: "fictional-id", CgroupVerified: true}
	}, name: func(string) string { return "app" }}}
	rows := p.rows(ebpf.Snapshot{
		At:    at.Add(time.Second),
		Execs: []ebpf.Exec{{Process: id, Argv: []string{"worker", "--token", "[redacted]"}, First: at, Last: at}},
		Activity: []ebpf.Activity{{Process: id, Dataset: ebpf.Dataset{Name: "tank/media"}, Op: ebpf.OpWrite,
			First: at.Add(time.Millisecond), Last: at.Add(time.Millisecond), Events: 2}},
		DiskReads: []ebpf.DiskRead{
			{Process: id, Pool: "tank", First: at.Add(-time.Millisecond), Last: at, Events: 1},
			{Process: other, Pool: "tank", First: at.Add(2 * time.Millisecond), Last: at.Add(2 * time.Millisecond), Events: 1},
			{Process: kernel, Pool: "tank", First: at.Add(3 * time.Millisecond), Last: at.Add(3 * time.Millisecond), Events: 1},
		},
		TxgSyncs: []ebpf.TxgSync{{Pool: "tank", Txg: 12, At: at.Add(4 * time.Millisecond), Mono: 7_000_123_456}},
		TxgWriters: []ebpf.TxgWriter{{Process: id, Dataset: ebpf.Dataset{Name: "tank/media"}, Txg: 12, Commits: 2,
			First: at.Add(5 * time.Millisecond), Last: at.Add(5 * time.Millisecond)}},
	})
	if len(rows) != 6 || lookups != 2 {
		t.Fatalf("rows = %d, /proc lookups = %d", len(rows), lookups)
	}
	if rows[0].Proc.Cmdline != "" || rows[2].Proc.Cmdline != "" || !rows[3].Proc.KernelThread {
		t.Errorf("identity from before exec, reused PID or kernel worker was overwritten")
	}
	proc := rows[1].Proc
	if proc.Start != "1234567890123456789" || proc.CgroupID != "9007199254740999" ||
		proc.Comm != "worker" || proc.Cmdline != "worker --token [redacted]" || proc.Container != "app" {
		t.Errorf("activity process = %+v", proc)
	}
	if rows[4].Kind != "txg_sync" || rows[4].Proc != nil || rows[4].MonoUS != 7_000_123 ||
		rows[5].Kind != "txg_writer" || rows[5].Txg != rows[4].Txg || rows[5].Verified == nil || *rows[5].Verified {
		t.Errorf("TXG sync/writer rows = %+v", rows[4:])
	}
}

func activityAt(process ebpf.Process, first, last time.Time) ebpf.Activity {
	return ebpf.Activity{Process: process, Dataset: ebpf.Dataset{Name: "tank/example"}, Op: ebpf.OpRead, First: first, Last: last, Events: 23}
}

func TestActiveSmbdRetainsProcCommandUntilIdleExpiry(t *testing.T) {
	start := time.Unix(5000, 0)
	actor := ebpf.Process{TGID: 21, StartBoot: 123456789, Comm: "smbd", CgroupID: 12}
	reads := 0
	p := processCache{attributor: instanceAttributor{
		read: func(pid int, ticks uint64, comm string, group uint64, command, container bool) attribution.InstanceMetadata {
			reads++
			if pid != int(actor.TGID) || ticks != actor.StartTicks() || comm != "smbd" || group != 12 || !command || !container {
				t.Fatalf("smbd read has wrong key or requested fields")
			}
			return attribution.InstanceMetadata{CommandLine: "smbd --foreground", CgroupVerified: true}
		},
	}}
	observe := func(at time.Time) {
		t.Helper()
		rows := p.rows(ebpf.Snapshot{At: at.Add(time.Second), Activity: []ebpf.Activity{activityAt(actor, at, at)}})
		if len(rows) != 1 || rows[0].Count != 23 || rows[0].Proc.Comm != "smbd" || rows[0].Proc.Cmdline != "smbd --foreground" || rows[0].Proc.Container != "" {
			t.Fatal("smbd identity or activity count lost")
		}
	}
	for i := range 6 {
		observe(start.Add(time.Duration(i) * identityIdle / 2))
	}
	if reads != 1 {
		t.Errorf("active smbd proc reads = %d, want 1", reads)
	}
	observe(start.Add(4 * identityIdle))
	if reads != 2 {
		t.Errorf("smbd proc reads after going idle = %d, want 2", reads)
	}
}

func TestResticExitAndRepeatedActivityKeepExecAndContainer(t *testing.T) {
	start := time.Unix(5000, 0)
	short := ebpf.Process{TGID: 71, StartBoot: 123456789, Comm: "restic", CgroupID: 81}
	live := ebpf.Process{TGID: 72, StartBoot: 133456789, Comm: "restic", CgroupID: 81}
	reads, names := 0, 0
	ready := false
	p := processCache{attributor: instanceAttributor{
		read: func(pid int, _ uint64, _ string, _ uint64, wantCommand, wantContainer bool) attribution.InstanceMetadata {
			reads++
			if pid == int(short.TGID) {
				if wantCommand || !wantContainer {
					t.Error("expected only container lookup for the exited process")
				}
				return attribution.InstanceMetadata{}
			}
			return attribution.InstanceMetadata{CommandLine: "/fake/bin/restic --json snapshots", CgroupVerified: true, ContainerID: "fictional-backup"}
		},
		name: func(id string) string {
			names++
			if id != "fictional-backup" {
				t.Fatal("unverified container reached resolver")
			}
			if ready {
				return "example-backup"
			}
			return ""
		},
	}}
	obs := func(now time.Time, execs []ebpf.Exec) []Row {
		return p.rows(ebpf.Snapshot{At: now.Add(time.Second), Execs: execs, Activity: []ebpf.Activity{
			activityAt(short, now, now), activityAt(live, now, now),
		}})
	}
	const invocation = "/fake/bin/restic --password-file [redacted]"
	rows := obs(start, []ebpf.Exec{{Process: short, Argv: []string{"/fake/bin/restic", "--password-file", "[redacted]"}, First: start.Add(-time.Second), Last: start.Add(-time.Second)}})
	if rows[0].Proc.Cmdline != invocation || rows[0].Proc.Container != "" || names != 1 || reads != 2 {
		t.Fatal("short-lived command lost or unresolved container retried in the same drain")
	}
	if rows[0].Proc.ContainerID != "fictional-backup" {
		t.Fatal("a container whose name is unresolved must still carry its id")
	}
	ready = true
	if rows := obs(start.Add(time.Second), nil); rows[0].Proc.Container != "" || names != 1 || reads != 2 {
		t.Fatal("unresolved container bypassed retry delay")
	}
	for _, offset := range []time.Duration{identityRetry, identityIdle / 2, identityIdle, 3 * identityIdle / 2} {
		rows = obs(start.Add(offset), nil)
		if rows[0].Proc.Cmdline != invocation || rows[0].Proc.Container != "example-backup" || rows[1].Proc.Container != "example-backup" {
			t.Fatal("restic command or verified shared cgroup name was lost")
		}
	}
	if reads != 2 || names != 2 {
		t.Errorf("restic proc reads = %d, registry calls = %d, want 2 each", reads, names)
	}
}

func TestObservedExecSeparatesSameCommAndCgroupMigration(t *testing.T) {
	start := time.Unix(5000, 0)
	actor := ebpf.Process{TGID: 21, StartBoot: 123456789, Comm: "smbd", CgroupID: 12}
	moved := actor
	moved.CgroupID++
	p := processCache{attributor: instanceAttributor{
		read: func(_ int, _ uint64, _ string, group uint64, _, _ bool) attribution.InstanceMetadata {
			id := "old-container"
			if group == moved.CgroupID {
				id = "new-container"
			}
			return attribution.InstanceMetadata{CgroupVerified: true, ContainerID: id}
		},
		name: func(id string) string { return id },
	}}
	prior := ebpf.Exec{Process: actor, Argv: []string{"smbd", "--old"}, First: start, Last: start}
	p.rows(ebpf.Snapshot{At: start.Add(time.Second), Execs: []ebpf.Exec{prior}})
	first, last := start.Add(2*time.Second), start.Add(3*time.Second)
	fresh := ebpf.Exec{Process: actor, Argv: []string{"smbd", "--new"}, Execs: 2, First: first, Last: last}
	rows := p.rows(ebpf.Snapshot{At: last.Add(time.Second), Execs: []ebpf.Exec{fresh}, Activity: []ebpf.Activity{
		activityAt(actor, start.Add(time.Millisecond), start.Add(time.Millisecond)),
		activityAt(actor, first.Add(-time.Millisecond), first),
		activityAt(actor, first.Add(time.Millisecond), first.Add(time.Millisecond)),
		activityAt(moved, last.Add(time.Millisecond), last.Add(time.Millisecond)),
	}})
	for i, want := range []struct{ command, container string }{
		{"smbd --old", "old-container"}, {"", "old-container"}, {"", "old-container"}, {"smbd --new", "new-container"},
	} {
		if proc := rows[i].Proc; proc.Cmdline != want.command || proc.Container != want.container {
			t.Errorf("row %d wrong command or cgroup", i)
		}
	}
	p.rows(ebpf.Snapshot{At: last.Add(2 * time.Second), Dropped: map[ebpf.Stream]uint64{ebpf.StreamExecs: 1}})
	rows = p.rows(ebpf.Snapshot{At: last.Add(3 * time.Second), Activity: []ebpf.Activity{activityAt(moved, last.Add(2*time.Second), last.Add(2*time.Second))}})
	if rows[0].Proc.Cmdline != "" || rows[0].Proc.Container != "new-container" {
		t.Fatal("exec loss retained unsafe argv or cleared verified cgroup")
	}
}

func TestExitedProducerUsesCgroupEvenWithoutLiveSibling(t *testing.T) {
	at := time.Unix(5000, 0)
	actor := ebpf.Process{TGID: 21, StartBoot: 123456789, Comm: "restic", CgroupID: 42}
	unknown := actor
	unknown.CgroupID = 43
	unknown.StartBoot++
	reads, scans := 0, 0
	p := processCache{attributor: instanceAttributor{
		read: func(_ int, _ uint64, _ string, _ uint64, _, _ bool) attribution.InstanceMetadata {
			reads++
			return attribution.InstanceMetadata{}
		},
		groups: func() map[uint64]attribution.ContainerCgroup {
			scans++
			return map[uint64]attribution.ContainerCgroup{actor.CgroupID: {ID: "example-backup", Path: "/docker/example-backup"}}
		},
		name: func(id string) string { return id },
	}}
	for i := range 3 {
		now := at.Add(time.Duration(i) * time.Second)
		rows := p.rows(ebpf.Snapshot{At: now.Add(time.Second), Activity: []ebpf.Activity{
			activityAt(actor, now, now), activityAt(unknown, now, now),
		}})
		if rows[0].Proc.Container != "example-backup" || rows[0].Proc.CgroupPath != "/docker/example-backup" ||
			rows[1].Proc.Container != "" || rows[1].Proc.CgroupPath != "" {
			t.Fatal("container cgroup missing or a different lifetime inherited it")
		}
	}
	if reads != 2 || scans != 1 {
		t.Errorf("proc reads = %d, cgroup scans = %d, want 2 and 1", reads, scans)
	}
}

func TestProcCommandHistoryAndExecWatermark(t *testing.T) {
	start := time.Unix(5000, 0)
	actor := ebpf.Process{TGID: 21, StartBoot: 123456789, Comm: "smbd"}
	p := processCache{attributor: instanceAttributor{
		read: func(_ int, _ uint64, _ string, _ uint64, _, _ bool) attribution.InstanceMetadata {
			return attribution.InstanceMetadata{CommandLine: "smbd --foreground", CommandAt: start.Add(time.Second)}
		},
	}}
	p.rows(ebpf.Snapshot{At: start.Add(time.Second), Activity: []ebpf.Activity{activityAt(actor, start, start)}})
	exec := start.Add(2 * time.Second)
	cut := start.Add(3 * time.Second)
	rows := p.rows(ebpf.Snapshot{
		At:      cut,
		Through: map[ebpf.Stream]time.Time{ebpf.StreamExecs: cut},
		Execs:   []ebpf.Exec{{Process: actor, Argv: []string{"smbd", "--no-process-group"}, First: exec, Last: exec}},
		Activity: []ebpf.Activity{
			activityAt(actor, start, start),
			activityAt(actor, exec, exec),
		},
		TxgWriters: []ebpf.TxgWriter{{Process: actor, First: cut.Add(time.Millisecond), Last: cut.Add(time.Millisecond), Commits: 5}},
	})
	if rows[0].Proc.Cmdline != "smbd --foreground" || rows[1].Proc.Cmdline != "smbd --no-process-group" || rows[2].Proc.Cmdline != "" || rows[2].Count != 5 {
		t.Fatal("command crossed an exec boundary or writer count was lost")
	}
}

func TestMetadataFollowsVerifiedCommandEpoch(t *testing.T) {
	start := time.Unix(5000, 0)
	actor := ebpf.Process{TGID: 25, StartBoot: 123456789, Comm: "worker"}
	reads := 0
	uid := uint32(0)
	p := processCache{attributor: instanceAttributor{read: func(_ int, _ uint64, _ string, _ uint64, _, _ bool) attribution.InstanceMetadata {
		reads++
		return attribution.InstanceMetadata{CommandAt: start, ParentCommand: "supervisor", UserID: &uid}
	}}}
	read := func(actor ebpf.Process, at time.Time, execs ...ebpf.Exec) *Process {
		rows := p.rows(ebpf.Snapshot{At: at.Add(time.Second), Execs: execs, Activity: []ebpf.Activity{activityAt(actor, at, at)}})
		return rows[0].Proc
	}
	for i := range 4 {
		proc := read(actor, start.Add(time.Duration(i)*time.Second))
		if proc.ParentCommand != "supervisor" || proc.UserID == nil || *proc.UserID != 0 || proc.Cmdline != "" {
			t.Fatalf("partial metadata missing: %+v", proc)
		}
	}
	at := start.Add(5 * time.Second)
	exec := ebpf.Exec{Process: actor, Argv: []string{"worker", "--run"}, First: at, Last: at}
	if proc := read(actor, at, exec); proc.ParentCommand != "" || proc.UserID != nil || proc.Cmdline != "worker --run" {
		t.Fatalf("reused pre-exec facts: %+v", proc)
	}
	if reads != 1 {
		t.Fatalf("metadata reads = %d, want one fill", reads)
	}
	actor.StartBoot++
	if proc := read(actor, at.Add(time.Second)); proc.UserID == nil || reads != 2 {
		t.Fatal("reused PID must fill independently")
	}
	stale := p.rows(ebpf.Snapshot{At: at.Add(2 * time.Second), Through: map[ebpf.Stream]time.Time{ebpf.StreamExecs: at}, Activity: []ebpf.Activity{activityAt(actor, at, at)}})[0].Proc
	if stale.UserID != nil || stale.ParentCommand != "" {
		t.Fatalf("metadata past exec watermark: %+v", stale)
	}
}

func TestCgroupPathSeparatesUnitsAndOutlivesFailedReads(t *testing.T) {
	at := time.Unix(5000, 0)
	cron := ebpf.Process{TGID: 21, StartBoot: 100, Comm: "rsync", CgroupID: 41}
	backup := ebpf.Process{TGID: 22, StartBoot: 200, Comm: "rsync", CgroupID: 42}
	exited := ebpf.Process{TGID: 23, StartBoot: 300, Comm: "rsync", CgroupID: 41}
	stranger := ebpf.Process{TGID: 24, StartBoot: 400, Comm: "rsync", CgroupID: 43}
	paths := map[uint64]string{41: "/system.slice/cron.service", 42: "/system.slice/backup.service"}
	const argv = "rsync -a /mnt/tank/src /mnt/tank/dst"
	alive := true
	var failedGroups []uint64
	p := processCache{attributor: instanceAttributor{
		read: func(_ int, _ uint64, _ string, group uint64, _, container bool) attribution.InstanceMetadata {
			if !alive {
				if container {
					failedGroups = append(failedGroups, group)
				}
				return attribution.InstanceMetadata{}
			}
			return attribution.InstanceMetadata{CommandLine: argv, CgroupVerified: true, CgroupPath: paths[group]}
		},
		name: func(string) string { return "" },
	}}
	rows := p.rows(ebpf.Snapshot{At: at.Add(time.Second), Activity: []ebpf.Activity{
		activityAt(cron, at, at), activityAt(backup, at, at),
	}})
	if rows[0].Proc.CgroupPath != paths[41] || rows[1].Proc.CgroupPath != paths[42] {
		t.Fatalf("units not told apart: %+v, %+v", rows[0].Proc, rows[1].Proc)
	}
	alive = false
	later := at.Add(time.Second)
	rows = p.rows(ebpf.Snapshot{
		At:    later.Add(time.Second),
		Execs: []ebpf.Exec{{Process: exited, Argv: []string{"rsync", "-a", "/mnt/tank/src", "/mnt/tank/dst"}, First: later, Last: later}},
		Activity: []ebpf.Activity{
			activityAt(cron, later, later),
			activityAt(exited, later.Add(time.Millisecond), later.Add(time.Millisecond)),
			activityAt(stranger, later.Add(2*time.Millisecond), later.Add(2*time.Millisecond)),
		},
	})
	if len(rows) != 3 {
		t.Fatalf("rows = %d, want 3", len(rows))
	}
	for _, row := range rows[:2] {
		if row.Proc.CgroupPath != paths[41] || row.Proc.Cmdline != argv {
			t.Errorf("a failed /proc read erased verified metadata: %+v", row.Proc)
		}
	}
	if !slices.Equal(failedGroups, []uint64{43}) {
		t.Errorf("failed cgroup reads = %v, want only the uncached cgroup 43", failedGroups)
	}
	if rows[2].Proc.CgroupPath != "" {
		t.Errorf("an unverified cgroup borrowed another unit's path: %+v", rows[2].Proc)
	}
}

func TestContainerAppContextFollowsVerifiedCgroup(t *testing.T) {
	at := time.Unix(5000, 0)
	live := ebpf.Process{TGID: 31, StartBoot: 123456789, Comm: "node", CgroupID: 55}
	exited := ebpf.Process{TGID: 32, StartBoot: 123456790, Comm: "node", CgroupID: 55}
	app := attribution.ContainerInfo{Name: "photos", Image: "example/photos:1.0", Project: "photos", Service: "server"}
	lookups := 0
	p := processCache{attributor: instanceAttributor{
		read: func(pid int, _ uint64, _ string, _ uint64, _, _ bool) attribution.InstanceMetadata {
			if pid != int(live.TGID) {
				return attribution.InstanceMetadata{}
			}
			return attribution.InstanceMetadata{CgroupVerified: true, ContainerID: "fictional-photos", CgroupPath: "/docker/fictional-photos"}
		},
		info: func(id string) attribution.ContainerInfo {
			lookups++
			if id != "fictional-photos" {
				t.Fatal("unverified container reached resolver")
			}
			return app
		},
	}}
	for i := range 2 {
		now := at.Add(time.Duration(i) * time.Second)
		rows := p.rows(ebpf.Snapshot{At: now.Add(time.Second), Activity: []ebpf.Activity{
			activityAt(live, now, now), activityAt(exited, now, now),
		}})
		for _, row := range rows {
			proc := row.Proc
			if proc.Container != app.Name || proc.ContainerImage != app.Image || proc.ComposeProject != app.Project || proc.ComposeService != app.Service {
				t.Fatalf("pid %d lost app context: %+v", proc.PID, *proc)
			}
		}
	}
	if lookups != 1 {
		t.Errorf("registry lookups = %d, want 1", lookups)
	}
}

func TestForkedWorkersShareOneCommandLine(t *testing.T) {
	at := time.Unix(5000, 0)
	argv := strings.Repeat("worker --input example ", 100)
	p := processCache{attributor: instanceAttributor{read: func(int, uint64, string, uint64, bool, bool) attribution.InstanceMetadata {
		return attribution.InstanceMetadata{CommandLine: strings.Clone(argv), CommandAt: at}
	}}}
	first := ebpf.Process{TGID: 21, StartBoot: 100, Comm: "worker"}
	second := ebpf.Process{TGID: 22, StartBoot: 200, Comm: "worker"}
	rows := p.rows(ebpf.Snapshot{At: at, Activity: []ebpf.Activity{activityAt(first, at, at), activityAt(second, at, at)}})
	a, b := rows[0].Proc.Cmdline, rows[1].Proc.Cmdline
	if a != argv || b != argv || unsafe.StringData(a) != unsafe.StringData(b) {
		t.Error("each fork retained its own copy of the same command line")
	}
}

func TestRowsShareOnlyUnchangedProcessRecords(t *testing.T) {
	at := time.Unix(5000, 0)
	actor := ebpf.Process{TGID: 21, StartBoot: 100, Comm: "worker"}
	p := processCache{}
	observe := func(id ebpf.Process, command string) *Process {
		at = at.Add(time.Minute)
		s := ebpf.Snapshot{At: at, Activity: []ebpf.Activity{activityAt(id, at, at)}}
		if command != "" {
			s.Execs = []ebpf.Exec{{Process: id, Argv: []string{command}, First: at, Last: at}}
		}
		return p.rows(s)[0].Proc
	}
	first := observe(actor, "before")
	other := actor
	other.TGID++
	observe(other, "other")
	if again := observe(actor, ""); again != first {
		t.Fatal("intermittent activity duplicated an unchanged process")
	}
	second := observe(actor, "after")
	if second == first || first.Cmdline != "before" || second.Cmdline != "after" {
		t.Fatal("re-exec lost the new command or changed a published row")
	}
	actor.StartBoot++
	if reused := observe(actor, "after"); reused == second || reused.Start == second.Start {
		t.Fatal("reused PID shared a previous process's record")
	}
}

func TestProcessRecordReuseIsBounded(t *testing.T) {
	at := time.Unix(5000, 0)
	s := ebpf.Snapshot{At: at}
	for pid := uint32(1); pid <= recordCap+1; pid++ {
		worker := ebpf.Process{TGID: pid, StartBoot: 100, Comm: "worker", KernelThread: true}
		s.Activity = append(s.Activity, activityAt(worker, at, at))
	}
	p := processCache{}
	rows := p.rows(s)
	if len(p.records.byKey) != recordCap || p.records.byKey[1] != nil {
		t.Fatal("record cache did not evict the oldest PID")
	}
	p.rows(ebpf.Snapshot{At: at.Add(identityIdle)})
	if len(p.records.byKey) != 0 || rows[0].Proc.PID != 1 || rows[recordCap].Proc.PID != recordCap+1 {
		t.Fatal("idle records must expire without changing published rows")
	}
}

func TestExecLossDiscardsArgvFromInsideTheLossWindow(t *testing.T) {
	at := time.Unix(5000, 0)
	lossEnd := at.Add(time.Second)
	actor := ebpf.Process{TGID: 21, StartBoot: 100, Comm: "worker"}
	exec := func(arg string, when time.Time) ebpf.Exec {
		return ebpf.Exec{Process: actor, Argv: []string{"worker", arg}, First: when, Last: when}
	}
	p := processCache{}
	rows := p.rows(ebpf.Snapshot{
		At: at, Dropped: map[ebpf.Stream]uint64{ebpf.StreamExecs: 1}, DroppedUntil: lossEnd,
		Execs:    []ebpf.Exec{exec("--lossy", at)},
		Activity: []ebpf.Activity{activityAt(actor, at, at)},
	})
	if rows[0].Proc.Cmdline != "" {
		t.Errorf("argv served from a drain that lost execs: %q", rows[0].Proc.Cmdline)
	}
	during, after := lossEnd.Add(-time.Millisecond), lossEnd.Add(time.Millisecond)
	rows = p.rows(ebpf.Snapshot{At: after.Add(time.Second), Execs: []ebpf.Exec{exec("--late", during)},
		Activity: []ebpf.Activity{activityAt(actor, after, after)}})
	if rows[0].Proc.Cmdline != "" {
		t.Errorf("a later drain served argv from inside the loss window: %q", rows[0].Proc.Cmdline)
	}
	rows = p.rows(ebpf.Snapshot{At: after.Add(2 * time.Second), Execs: []ebpf.Exec{exec("--fresh", after)},
		Activity: []ebpf.Activity{activityAt(actor, after, after)}})
	if rows[0].Proc.Cmdline != "worker --fresh" {
		t.Errorf("argv after the loss window = %q", rows[0].Proc.Cmdline)
	}
}

func TestWriterRowsDoNotRetainTheSnapshot(t *testing.T) {
	at := time.UnixMilli(5000)
	snapshot := ebpf.Snapshot{At: at, TxgWriters: []ebpf.TxgWriter{{Verified: true, First: at, Last: at}}}
	rows := (&processCache{}).rows(snapshot)
	if rows[0].Verified == &snapshot.TxgWriters[0].Verified || !*rows[0].Verified {
		t.Error("the verified flag must be a copy, or it keeps every writer entry alive")
	}
}
