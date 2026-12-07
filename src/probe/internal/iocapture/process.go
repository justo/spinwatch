package iocapture

import (
	"cmp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
)

type execInfo struct {
	first, last time.Time
	cmdline     string
}

type processCache struct {
	container func(int, uint64, string, uint64) string
	execs     map[ebpf.Process]execInfo
}

const (
	execCacheAge = 15 * time.Minute
	execCacheCap = 16384
)

func (p *processCache) rows(snapshot ebpf.Snapshot) []Row {
	execs := make(map[ebpf.Process]execInfo, len(snapshot.Execs))
	for _, entry := range snapshot.Execs {
		execs[entry.Process] = execInfo{entry.First, entry.Last, strings.Join(entry.Argv, " ")}
	}
	containers := make(map[ebpf.Process]string)
	process := func(event ebpf.Process, at time.Time) *Process {
		info := &Process{
			PID: event.TGID, Start: strconv.FormatUint(event.StartBoot, 10), Comm: event.Comm, KernelThread: event.KernelThread,
		}
		if event.CgroupID != 0 {
			info.CgroupID = strconv.FormatUint(event.CgroupID, 10)
		}
		prior := p.execs[event]
		if fresh, ok := execs[event]; ok && !at.Before(fresh.first) {
			prior = fresh
		}
		if !prior.last.IsZero() && !at.Before(prior.last) {
			info.Cmdline = prior.cmdline
		}
		if p.container != nil && !event.KernelThread {
			name, seen := containers[event]
			if !seen {
				name = p.container(int(event.TGID), event.StartTicks(), event.Comm, event.CgroupID)
				containers[event] = name
			}
			info.Container = name
		}
		return info
	}

	rows := make([]Row, 0, len(snapshot.Activity)+len(snapshot.DiskReads)+len(snapshot.TxgSyncs)+len(snapshot.TxgWriters))
	for _, entry := range snapshot.Activity {
		rows = append(rows, Row{Kind: "activity", Pool: entry.Dataset.Pool(), Dataset: entry.Dataset.Name,
			FirstMS: entry.First.UnixMilli(), LastMS: entry.Last.UnixMilli(),
			Proc: process(entry.Process, entry.First), Op: entry.Op.String(), Count: entry.Events})
	}
	for _, entry := range snapshot.DiskReads {
		rows = append(rows, Row{Kind: "disk_read", Pool: entry.Pool, Op: "read",
			FirstMS: entry.First.UnixMilli(), LastMS: entry.Last.UnixMilli(),
			Proc: process(entry.Process, entry.First), Count: entry.Events})
	}
	for _, entry := range snapshot.TxgSyncs {
		rows = append(rows, Row{Kind: "txg_sync", Pool: entry.Pool, Txg: entry.Txg,
			FirstMS: entry.At.UnixMilli(), LastMS: entry.At.UnixMilli()})
	}
	for _, entry := range snapshot.TxgWriters {
		rows = append(rows, Row{Kind: "txg_writer", Pool: entry.Dataset.Pool(), Dataset: entry.Dataset.Name,
			FirstMS: entry.First.UnixMilli(), LastMS: entry.Last.UnixMilli(),
			Proc: process(entry.Process, entry.First), Txg: entry.Txg, Verified: &entry.Verified, Count: entry.Commits})
	}
	slices.SortStableFunc(rows, func(a, b Row) int { return cmp.Compare(a.FirstMS, b.FirstMS) })

	for id, info := range p.execs {
		if snapshot.At.Sub(info.last) > execCacheAge {
			delete(p.execs, id)
		}
	}
	if len(p.execs)+len(execs) > execCacheCap {
		clear(p.execs)
	}
	for id, info := range execs {
		if len(p.execs) == execCacheCap {
			break
		}
		p.execs[id] = info
	}
	return rows
}
