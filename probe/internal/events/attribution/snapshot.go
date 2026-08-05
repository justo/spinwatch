package attribution

import (
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Host process snapshot (#173).
//
// Knowledge-base signatures have to be written against what processes actually
// report — the comm the kernel holds after any prctl rename, the argv after any
// setproctitle rewrite, the real parent, the cgroup path. Guessing those from
// documentation is how you get a signature that never fires, or one that fires
// far too broadly. `middlewared` presenting as `asyncio_loop` is the cautionary
// example: nothing in the docs says so.
//
// This is the same /proc reader the fanotify path uses, run across every PID
// instead of on one. That matters for what it costs to ship: no new privilege,
// no host binary, no nsenter, no exec. The probe already runs with pid:host, so
// the process table is simply there to be read.
//
// What it cannot see is anything not running at the instant it samples. Short,
// periodic wakers — a snapshot task, a replication job, a nightly sync — are
// exactly the processes worth cataloguing and exactly the ones a single walk
// misses, which is why sampling exists below.

// ProcessFact is one distinct process observed during a snapshot. Field names
// mirror the enrichment signals on ProcessAttribution so a fixture harvested
// here lines up with what a live attribution would have produced.
type ProcessFact struct {
	PID           int    `json:"pid"`
	Comm          string `json:"comm"`
	CommandLine   string `json:"command_line"`
	ParentPID     int    `json:"parent_pid"`
	ParentProcess string `json:"parent_process"`
	UserID        *int   `json:"user_id"`
	CgroupPath    string `json:"cgroup_path"`
	Runtime       string `json:"runtime"`
	ContainerID   string `json:"container_id"`
	ContainerName string `json:"container_name"`

	// How many samples this process appeared in. With samples > 1 this is the
	// signal that separates a resident daemon (seen in all of them) from a
	// short-lived periodic task (seen in one) — which is precisely the
	// distinction that decides whether a program needs a knowledge-base entry.
	Seen int `json:"seen"`
}

// Snapshot bounds. A caller-supplied sample count and interval are clamped
// rather than rejected: this is a diagnostic endpoint, and a nonsensical query
// string should still return useful data instead of a 400.
const (
	MaxSnapshotSamples   = 10
	MinSnapshotInterval  = 100 * time.Millisecond
	MaxSnapshotInterval  = 2 * time.Second
	DefaultSnapshotSleep = time.Second
)

// ClampSnapshotParams applies the bounds above, so the ceiling on one request
// is MaxSnapshotSamples × MaxSnapshotInterval — currently 20 seconds.
func ClampSnapshotParams(samples int, interval time.Duration) (int, time.Duration) {
	if samples < 1 {
		samples = 1
	}
	if samples > MaxSnapshotSamples {
		samples = MaxSnapshotSamples
	}
	if interval < MinSnapshotInterval {
		interval = MinSnapshotInterval
	}
	if interval > MaxSnapshotInterval {
		interval = MaxSnapshotInterval
	}
	return samples, interval
}

// Snapshot reads every process the probe can see, optionally sampling several
// times to catch short-lived ones. Facts are unioned across samples on their
// identifying values, so a daemon present throughout yields one entry with a
// Seen count, not one entry per sample.
//
// Command lines are redacted before they are returned — see redact.go.
//
// The per-PID cache is deliberately bypassed. It exists to keep a burst of
// events from one process off /proc, and holds 1024 entries; filling it with a
// few hundred one-shot snapshot reads would evict the live capture path's
// working set to no benefit.
func (a *Attributor) Snapshot(samples int, interval time.Duration) []ProcessFact {
	samples, interval = ClampSnapshotParams(samples, interval)

	// Keyed on the values that identify a process rather than an execution, so
	// the same daemon seen in five samples collapses to one fact. PID is
	// excluded: it is an execution detail, and including it would defeat the
	// union for anything that restarts mid-snapshot.
	union := make(map[string]*ProcessFact)
	// Container names come from an external resolver; one lookup per container
	// per snapshot is plenty.
	names := make(map[string]string)

	for i := range samples {
		if i > 0 {
			time.Sleep(interval)
		}
		for _, pid := range a.visiblePIDs() {
			fact := a.factFor(pid, names)
			if fact == nil {
				continue
			}
			key := fact.Comm + "\x1f" + fact.CommandLine + "\x1f" +
				strconv.Itoa(fact.ParentPID) + "\x1f" + fact.CgroupPath
			if existing, ok := union[key]; ok {
				existing.Seen++
				continue
			}
			fact.Seen = 1
			union[key] = fact
		}
	}

	facts := make([]ProcessFact, 0, len(union))
	for _, f := range union {
		facts = append(facts, *f)
	}
	// Stable ordering keeps a committed fixture diffable across harvests.
	sort.Slice(facts, func(i, j int) bool {
		if facts[i].Comm != facts[j].Comm {
			return facts[i].Comm < facts[j].Comm
		}
		return facts[i].PID < facts[j].PID
	})
	return facts
}

// visiblePIDs lists the numeric entries of /proc. Errors are swallowed: a
// partial snapshot is worth more than none, and PIDs vanishing mid-walk is
// normal rather than exceptional.
func (a *Attributor) visiblePIDs() []int {
	entries, err := os.ReadDir(a.proc.root)
	if err != nil {
		return nil
	}
	pids := make([]int, 0, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		pids = append(pids, pid)
	}
	return pids
}

// factFor reads one PID. Returns nil when the process has already exited —
// distinguished from an unreadable-but-live process by comm being empty, since
// every live process has a comm even when its cmdline is empty (kernel threads).
//
// Kernel threads are deliberately kept: ZFS's own workers are among the most
// common things seen touching a pool, and a catalogue that omitted them would
// be missing the answer to a frequently asked question.
func (a *Attributor) factFor(pid int, names map[string]string) *ProcessFact {
	comm := a.proc.comm(pid)
	if comm == "" {
		return nil
	}

	fact := &ProcessFact{
		PID:         pid,
		Comm:        comm,
		CommandLine: strings.Join(redactArgs(a.proc.args(pid)), " "),
		UserID:      a.proc.userID(pid),
	}
	if ppid := a.proc.parentPID(pid); ppid > 0 {
		fact.ParentPID = ppid
		fact.ParentProcess = a.proc.comm(ppid)
	}

	lines := a.proc.cgroupLines(pid)
	fact.CgroupPath = primaryCgroupPath(lines)
	fact.Runtime = detectRuntime(fact.CgroupPath)
	fact.ContainerID = containerIDFromLines(lines)
	if fact.ContainerID != "" {
		name, ok := names[fact.ContainerID]
		if !ok {
			name = a.resolver.Resolve(fact.ContainerID)
			names[fact.ContainerID] = name
		}
		fact.ContainerName = name
	}
	return fact
}
