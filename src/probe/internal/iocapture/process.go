package iocapture

import (
	"cmp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unique"

	"github.com/justo/spinwatch/src/probe/internal/attribution"
	"github.com/justo/spinwatch/src/probe/internal/ebpf"
)

type InstanceAttributor interface {
	ReadInstance(pid int, startTicks uint64, comm string, cgroupID uint64, command, container bool) attribution.InstanceMetadata
	Container(id string) attribution.ContainerInfo
	ContainerCgroups() map[uint64]attribution.ContainerCgroup
}

type processKey struct {
	pid   uint32
	start uint64
}

type execInfo struct {
	first, last time.Time
	cmdline     string
}

type procCommand struct {
	readAt, execAt time.Time
	comm, cmdline  string
	shared         unique.Handle[string] // keeps cmdline's canonical copy alive for forks with the same argv
	parentCommand  string
	userID         *uint32
}

type commandInfo struct {
	latest, previous execInfo
	proc             procCommand
}

type containerInfo struct {
	id, path string
	app      attribution.ContainerInfo
	retryAt  time.Time
}

type procRetry struct {
	commandAt, containerAt time.Time
	execAt                 time.Time
}

type processCache struct {
	attributor    InstanceAttributor
	commands      identityCache[processKey, commandInfo]
	cgroups       identityCache[uint64, containerInfo]
	procRetry     identityCache[ebpf.Process, procRetry]
	records       identityCache[uint32, *Process]
	groupScanAt   time.Time
	groupScan     map[uint64]attribution.ContainerCgroup
	execLossUntil time.Time
}

const identityRetry = 15 * time.Second

// Keep the reuse cache small under PID churn. Eviction only costs a chance
// to share a record, since attribution is resolved independently for each row.
const recordCap = 1024

func (p *processCache) rows(snapshot ebpf.Snapshot) []Row {
	now := snapshot.At
	execLoss := snapshot.Dropped[ebpf.StreamExecs] != 0
	if execLoss {
		p.commands = identityCache[processKey, commandInfo]{}
		p.procRetry = identityCache[ebpf.Process, procRetry]{}
		if snapshot.DroppedUntil.After(p.execLossUntil) {
			p.execLossUntil = snapshot.DroppedUntil
		}
	}
	p.commands.expire(now)
	p.cgroups.expire(now)
	p.procRetry.expire(now)
	p.records.expire(now)
	for _, entry := range snapshot.Execs {
		if !entry.Last.After(p.execLossUntil) {
			continue
		}
		key := processKey{entry.TGID, entry.StartBoot}
		info := p.commands.get(key, now)
		if info == nil {
			info = p.commands.put(key, commandInfo{}, now)
		}
		if entry.Last.After(info.latest.last) {
			info.previous = info.latest
			info.latest = execInfo{entry.First, entry.Last, strings.Join(entry.Argv, " ")}
		}
	}

	type pendingName struct {
		proc   *Process
		cgroup uint64
	}
	var pending []pendingName
	execThrough := snapshot.Through[ebpf.StreamExecs]
	process := func(event ebpf.Process, first, last time.Time) *Process {
		info := &Process{
			PID: event.TGID, Start: strconv.FormatUint(event.StartBoot, 10), Comm: event.Comm, KernelThread: event.KernelThread,
		}
		if event.CgroupID != 0 {
			info.CgroupID = strconv.FormatUint(event.CgroupID, 10)
		}
		if !event.KernelThread && event.TGID != 0 && event.StartBoot != 0 {
			// If the exec watermark lags this row, the process may already have re-execed.
			commandUncertain := execLoss || first.Before(p.execLossUntil) || !execThrough.IsZero() && !last.Before(execThrough)
			group := p.lookup(info, event, first, last, now, commandUncertain)
			p.setGroup(info, group, now)
			if group == nil && event.CgroupID != 0 {
				pending = append(pending, pendingName{info, event.CgroupID})
			}
		}
		return info
	}

	rows := make([]Row, 0, len(snapshot.Activity)+len(snapshot.DiskReads)+len(snapshot.TxgSyncs)+len(snapshot.TxgWriters))
	for _, entry := range snapshot.Activity {
		rows = append(rows, Row{Kind: "activity", Pool: entry.Dataset.Pool(), Dataset: entry.Dataset.Name,
			FirstMS: entry.First.UnixMilli(), LastMS: entry.Last.UnixMilli(),
			Proc: process(entry.Process, entry.First, entry.Last), Op: entry.Op.String(), Count: entry.Events})
	}
	for _, entry := range snapshot.DiskReads {
		rows = append(rows, Row{Kind: "disk_read", Pool: entry.Pool, Op: "read",
			FirstMS: entry.First.UnixMilli(), LastMS: entry.Last.UnixMilli(),
			Proc: process(entry.Process, entry.First, entry.Last), Count: entry.Events})
	}
	for _, entry := range snapshot.TxgSyncs {
		rows = append(rows, Row{Kind: "txg_sync", Pool: entry.Pool, Txg: entry.Txg, MonoUS: entry.Mono / 1000,
			FirstMS: entry.At.UnixMilli(), LastMS: entry.At.UnixMilli()})
	}
	for _, entry := range snapshot.TxgWriters {
		verified := entry.Verified // &entry.Verified would keep the whole entry alive for the feed's lifetime
		rows = append(rows, Row{Kind: "txg_writer", Pool: entry.Dataset.Pool(), Dataset: entry.Dataset.Name,
			FirstMS: entry.First.UnixMilli(), LastMS: entry.Last.UnixMilli(),
			Proc: process(entry.Process, entry.First, entry.Last), Txg: entry.Txg, Verified: &verified, Count: entry.Commits})
	}
	// A live sibling can establish the cgroup for a process that has already exited.
	for _, entry := range pending {
		group := p.cgroups.get(entry.cgroup, now)
		if group == nil && p.attributor != nil {
			if !now.Before(p.groupScanAt) {
				p.groupScan = p.attributor.ContainerCgroups()
				p.groupScanAt = now.Add(identityRetry)
			}
			if scanned := p.groupScan[entry.cgroup]; scanned.ID != "" {
				group = p.cgroups.put(entry.cgroup, containerInfo{id: scanned.ID, path: scanned.Path}, now)
			}
		}
		p.setGroup(entry.proc, group, now)
	}
	// Only share completed records. PID finds a candidate, never supplies
	// metadata: the lifetime, command and every other field must still match.
	for i := range rows {
		proc := rows[i].Proc
		if proc == nil {
			continue
		}
		if prior := p.records.get(proc.PID, now); prior == nil {
			p.records.putBounded(proc.PID, proc, now, recordCap)
		} else if **prior == *proc {
			rows[i].Proc = *prior
		} else {
			*prior = proc
		}
	}
	slices.SortStableFunc(rows, func(a, b Row) int { return cmp.Compare(a.FirstMS, b.FirstMS) })
	return rows
}

func (p *processCache) lookup(info *Process, event ebpf.Process, first, last, now time.Time, commandUncertain bool) *containerInfo {
	var cmdline string
	key := processKey{event.TGID, event.StartBoot}
	cmd := p.commands.get(key, now)
	var canRead bool
	var execAt time.Time
	if !commandUncertain {
		cmdline, execAt, canRead = cmd.commandAt(first, last, event.Comm)
	}
	current := !commandUncertain && (cmd == nil || !first.Before(cmd.latest.last))
	group := p.cgroups.get(event.CgroupID, now)
	wantCommand := cmdline == "" && canRead
	wantContainer := group == nil && event.CgroupID != 0
	if p.attributor != nil && (wantCommand || wantContainer) {
		retry := p.procRetry.get(event, now)
		if retry != nil {
			wantCommand = wantCommand && (!retry.execAt.Equal(execAt) || !now.Before(retry.commandAt))
			wantContainer = wantContainer && !now.Before(retry.containerAt)
		}
		if wantCommand || wantContainer {
			read := p.attributor.ReadInstance(int(event.TGID), event.StartTicks(), event.Comm, event.CgroupID, wantCommand, wantContainer)
			// Keep optional facts in the same exec epoch as argv. Only
			// use an existing cache fill, never open /proc solely for them.
			if current &&
				(read.CommandLine != "" || read.UserID != nil || read.ParentCommand != "") {
				if cmd == nil {
					cmd = p.commands.put(key, commandInfo{}, now)
				}
				if wantCommand || cmd.proc.comm != event.Comm || !cmd.proc.execAt.Equal(execAt) {
					// Every forked worker inherits its parent's argv, up to 16 KiB that each feed row would otherwise copy.
					shared := unique.Make(read.CommandLine)
					cmd.proc = procCommand{readAt: read.CommandAt, execAt: execAt, comm: event.Comm, cmdline: shared.Value(),
						shared: shared, parentCommand: read.ParentCommand, userID: read.UserID}
				}
				if read.CommandLine != "" {
					cmdline = cmd.proc.cmdline
				}
			}
			if read.CgroupVerified {
				group = p.cgroups.put(event.CgroupID, containerInfo{id: read.ContainerID, path: read.CgroupPath}, now)
			}
			commandMiss := wantCommand && read.CommandLine == ""
			containerMiss := wantContainer && !read.CgroupVerified
			if commandMiss || containerMiss {
				if retry == nil {
					retry = p.procRetry.put(event, procRetry{}, now)
				}
				if commandMiss {
					retry.execAt = execAt
					retry.commandAt = now.Add(identityRetry)
				}
				if containerMiss {
					retry.containerAt = now.Add(identityRetry)
				}
			}
		}
	}
	info.Cmdline = cmdline
	if current && cmd != nil && cmd.proc.comm == event.Comm && cmd.proc.execAt.Equal(execAt) {
		info.ParentCommand, info.UserID = cmd.proc.parentCommand, cmd.proc.userID
	}
	return group
}

func (p *processCache) setGroup(proc *Process, group *containerInfo, now time.Time) {
	if group == nil {
		return
	}
	proc.CgroupPath = group.path
	proc.ContainerID = group.id
	app := p.containerApp(group, now)
	proc.Container, proc.ContainerImage, proc.ComposeProject, proc.ComposeService = app.Name, app.Image, app.Project, app.Service
}

func (p *processCache) containerApp(group *containerInfo, now time.Time) attribution.ContainerInfo {
	if group.id != "" && group.app.Name == "" && !now.Before(group.retryAt) {
		group.app = p.attributor.Container(group.id)
		group.retryAt = now.Add(identityRetry)
	}
	return group.app
}

func (c *commandInfo) commandAt(first, last time.Time, comm string) (string, time.Time, bool) {
	if c == nil {
		return "", time.Time{}, true
	}
	entry := c.latest
	canRead := true
	if !entry.first.IsZero() && first.Before(entry.first) {
		if !last.Before(entry.first) {
			return "", time.Time{}, false
		}
		entry = c.previous
		canRead = false
	}
	// An exec row keeps only the last argv when several execs share a drain.
	if first.Before(entry.last) {
		return "", time.Time{}, false
	}
	if entry.cmdline != "" {
		return entry.cmdline, entry.last, false
	}
	if c.proc.cmdline != "" && c.proc.comm == comm && c.proc.execAt.Equal(entry.last) && (canRead || c.proc.readAt.Before(c.latest.first)) {
		return c.proc.cmdline, entry.last, false
	}
	return "", entry.last, canRead
}
