package ebpf

import (
	"fmt"
	"os"
	"slices"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/procstat"
)

// selfProc is the probe's own identity as /proc reports it, which the exec self-test must reproduce.
type selfProc struct {
	tgid       uint32
	comm       string
	startTicks uint64
	argv       []string // what the exec program keeps of /proc/self/cmdline, masked
}

func readSelfProc() (selfProc, error) {
	comm, err := os.ReadFile("/proc/self/comm")
	if err != nil {
		return selfProc{}, err
	}
	stat, err := os.ReadFile("/proc/self/stat")
	if err != nil {
		return selfProc{}, err
	}
	cmdline, err := os.ReadFile("/proc/self/cmdline")
	if err != nil {
		return selfProc{}, err
	}
	ticks, err := procstat.StartTicks(string(stat))
	if err != nil {
		return selfProc{}, err
	}
	return selfProc{
		tgid:       uint32(os.Getpid()),
		comm:       strings.TrimSuffix(string(comm), "\n"),
		startTicks: ticks,
		argv:       keptArgv(cmdline),
	}, nil
}

// keptArgv is what a drain makes of an argument area after the exec program keeps argvLen bytes of it.
func keptArgv(cmdline []byte) []string {
	args, _ := splitArgv(cmdline[:min(len(cmdline), argvLen)], len(cmdline))
	return args
}

// checkSelfExec finds the row the self-test's exec run wrote and checks what the kernel read
// (CO-RE task and mm fields, buffer swap, decoding) against /proc.
func checkSelfExec(execs []Exec, self selfProc) error {
	for _, e := range execs {
		if e.TGID != self.tgid {
			continue
		}
		switch {
		case e.Comm != self.comm:
			return fmt.Errorf("exec row comm %q, /proc says %q", e.Comm, self.comm)
		case e.StartTicks() != self.startTicks:
			return fmt.Errorf("exec row start %d ticks, /proc says %d", e.StartTicks(), self.startTicks)
		case !slices.Equal(e.Argv, self.argv): // never print argv: an unmasked secret would reach the log
			return fmt.Errorf("exec row argv differs from /proc (%d arguments, want %d)", len(e.Argv), len(self.argv))
		case e.Execs != 1:
			return fmt.Errorf("exec row counts %d execs, want 1", e.Execs)
		}
		return nil
	}
	return fmt.Errorf("no exec row for the probe (tgid %d) among %d rows", self.tgid, len(execs))
}

// CheckResult is the state of a runtime check: pending until enough evidence, then final.
type CheckResult string

const (
	CheckPending   CheckResult = "pending"
	CheckConfirmed CheckResult = "confirmed"
	CheckFailed    CheckResult = "failed"
)

// devCheckBusyDrains is how many drains with ZPL calls may pass without a match before failing.
const devCheckBusyDrains = 60

// DevCheck checks one ZPL device lookup against mountinfo. TestZFS exercises each hook's lookup.
type DevCheck struct {
	busy   int
	result CheckResult
}

// Observe takes one snapshot and the devices of every ZFS mount in PID 1's mountinfo (any pool).
func (c *DevCheck) Observe(s Snapshot, zfsDevs map[Dev]bool) CheckResult {
	if c.result == CheckConfirmed || c.result == CheckFailed {
		return c.result
	}
	c.result = CheckPending
	// Another mount can overwrite the global sample before Drain reads it.
	for _, row := range s.Activity {
		if zfsDevs[row.Dataset.Dev] {
			c.result = CheckConfirmed
			return c.result
		}
	}
	if zplCalls(s.HookCalls) == 0 {
		return c.result
	}
	if zfsDevs[s.DevSample] {
		c.result = CheckConfirmed
		return c.result
	}
	c.busy++
	if c.busy >= devCheckBusyDrains {
		c.result = CheckFailed
	}
	return c.result
}

func zplCalls(calls map[Hook]uint64) uint64 {
	var n uint64
	for _, h := range zplHooks {
		n += calls[h]
	}
	return n
}

// A credited txg was the pool's open txg at commit, at most 3 ahead of the one syncing. It is
// credited at the call's return, which can be many syncs later: hence the slack behind.
const (
	txgAhead          = 3
	txgBehind         = 64
	txgCheckBlock     = 20 // rows per pool judged together
	txgCheckMaxBadPct = 10
	txgCheckWaiting   = 256 // rows kept per pool until its first sync is seen
)

// TxgCheck judges txg_writers per pool for as long as it runs: each block of writer txgs must sit
// next to that pool's spa_sync txgs (README, "Self-checks"). The reason names evidence, not a cause.
type TxgCheck struct {
	pools  map[string]*poolTxgs
	failed string
}

type poolTxgs struct {
	synced     uint64   // latest spa_sync txg seen; 0 until one is
	waiting    []uint64 // writer txgs seen before the first sync, judged when it comes
	judged     int
	bad        int
	result     CheckResult
	everJudged bool
}

// Observe judges one snapshot's writer rows and marks a confirmed pool's Verified. Any pool failing
// fails it for good; it is confirmed when every pool that had writers is.
func (c *TxgCheck) Observe(s *Snapshot) (CheckResult, string) {
	if c.failed != "" {
		return CheckFailed, c.failed
	}
	if c.pools == nil {
		c.pools = map[string]*poolTxgs{}
	}
	pool := func(name string) *poolTxgs {
		if c.pools[name] == nil {
			c.pools[name] = &poolTxgs{result: CheckPending}
		}
		return c.pools[name]
	}
	for _, sync := range s.TxgSyncs {
		p := pool(sync.Pool)
		p.synced = max(p.synced, sync.Txg)
	}
	for _, w := range s.TxgWriters {
		p := pool(w.Dataset.Pool())
		if p.synced == 0 {
			if len(p.waiting) < txgCheckWaiting {
				p.waiting = append(p.waiting, w.Txg)
			}
			continue
		}
		p.waiting = append(p.waiting, w.Txg)
		for _, txg := range p.waiting {
			if why := p.judge(txg); why != "" {
				c.failed = fmt.Sprintf("pool %s: %s", w.Dataset.Pool(), why)
				return CheckFailed, c.failed
			}
		}
		p.waiting = p.waiting[:0]
	}
	all := CheckConfirmed
	for _, p := range c.pools {
		if p.result != CheckConfirmed && (p.everJudged || len(p.waiting) > 0) {
			all = CheckPending
		}
	}
	for i := range s.TxgWriters {
		s.TxgWriters[i].Verified = c.pools[s.TxgWriters[i].Dataset.Pool()].result == CheckConfirmed
	}
	return all, ""
}

// judge counts one writer txg against the pool's latest sync; a full block that is too often
// out of range returns why.
func (p *poolTxgs) judge(txg uint64) string {
	p.judged++
	p.everJudged = true
	if txg == 0 || txg > p.synced+txgAhead || txg+txgBehind < p.synced {
		p.bad++
	}
	if p.judged < txgCheckBlock {
		return ""
	}
	bad, judged := p.bad, p.judged
	p.judged, p.bad = 0, 0
	if bad*100 > judged*txgCheckMaxBadPct {
		p.result = CheckFailed
		return fmt.Sprintf("%d of %d writer txgs outside [synced-%d, synced+%d] of its spa_sync txgs", bad, judged, txgBehind, txgAhead)
	}
	p.result = CheckConfirmed
	return ""
}

// UseEBPF decides the capture backend: eBPF unless Open failed or the runtime dev check failed.
func UseEBPF(r Report, dev CheckResult) (bool, string) {
	switch {
	case r.Verdict == VerdictFailed || r.Verdict == "":
		return false, "ebpf: " + r.Reason
	case dev == CheckFailed:
		return false, "ebpf: ZPL hooks never read the device of a mounted ZFS dataset"
	}
	return true, ""
}
