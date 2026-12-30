package ebpf

import (
	"fmt"
	"maps"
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
	args, _ := splitArgv(cmdline[:min(len(cmdline), argvLen)], uint32(len(cmdline)))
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

// A credited txg was the pool's open txg at commit, at most 3 ahead of the one syncing then. It
// is credited at the call's return, which can be many syncs later: hence the slack behind.
const (
	txgAhead          = 3
	txgBehind         = 64
	txgCheckBlock     = 20 // rows per pool counted together for the failure check
	txgCheckMaxBadPct = 10
	txgCheckWaiting   = 256 // rows held per pool until its first sync is seen
)

// TxgCheck verifies each txg_writers row against its own pool's spa_sync txgs, and fails the unit
// when a block of a pool's rows is too often outside them (README, "Self-checks"). The reason
// names evidence, not a cause.
type TxgCheck struct {
	pools  map[string]*poolTxgs
	failed string
}

type poolTxgs struct {
	synced  uint64 // the last spa_sync's txg; 0 until one is seen
	low     uint64 // the lowest and highest txg the pool was syncing at any time since the last drain
	high    uint64
	waiting []TxgWriter // rows held until the first sync, judged and emitted when it comes
	judged  int
	bad     int
}

// Observe sets each writer row's Verified and keeps back the rows of a pool with no sync yet, which
// a later call returns once judged. lost counts rows dropped because that hold was full. A failed
// block fails it for good.
func (c *TxgCheck) Observe(s *Snapshot) (lost int, failed string) {
	if c.failed != "" {
		return 0, c.failed
	}
	if c.pools == nil {
		c.pools = map[string]*poolTxgs{}
	}
	pool := func(name string) *poolTxgs {
		if c.pools[name] == nil {
			c.pools[name] = &poolTxgs{}
		}
		return c.pools[name]
	}
	for _, p := range c.pools {
		p.low, p.high = p.synced, p.synced
	}
	for _, sync := range s.TxgSyncs {
		p := pool(sync.Pool)
		if p.synced == 0 {
			p.low = sync.Txg
		}
		p.synced = sync.Txg // may go back: a pool recreated under its old name starts over
		p.low, p.high = min(p.low, sync.Txg), max(p.high, sync.Txg)
	}
	var judged []TxgWriter
	for _, name := range slices.Sorted(maps.Keys(c.pools)) {
		p := c.pools[name]
		if p.synced == 0 || len(p.waiting) == 0 {
			continue
		}
		for _, w := range p.waiting {
			if why := p.judge(&w); why != "" {
				return lost, c.fail(name, why)
			}
			judged = append(judged, w)
		}
		p.waiting = nil
	}
	for _, w := range s.TxgWriters {
		name := w.Dataset.Pool()
		p := pool(name)
		if p.synced == 0 {
			if len(p.waiting) < txgCheckWaiting {
				p.waiting = append(p.waiting, w)
			} else {
				lost++
			}
			continue
		}
		if why := p.judge(&w); why != "" {
			return lost, c.fail(name, why)
		}
		judged = append(judged, w)
	}
	s.TxgWriters = judged
	return lost, ""
}

// Retain forgets every pool not named, so one watched again waits for a fresh sync instead of
// judging its writers against the txg it last synced before it was unwatched.
func (c *TxgCheck) Retain(names []string) {
	for name := range c.pools {
		if !slices.Contains(names, name) {
			delete(c.pools, name)
		}
	}
}

func (c *TxgCheck) fail(pool, why string) string {
	c.failed = fmt.Sprintf("pool %s: %s", pool, why)
	return c.failed
}

// judge verifies one row against the syncs its drain covers. It returns why as soon as a block has
// more rows out of range than a full block may hold, so a broken unit stops at its 3rd bad row.
func (p *poolTxgs) judge(w *TxgWriter) string {
	w.Verified = w.Txg != 0 && w.Txg <= p.high+txgAhead && w.Txg+txgBehind >= p.low
	p.judged++
	if !w.Verified {
		p.bad++
	}
	if p.bad*100 > txgCheckBlock*txgCheckMaxBadPct {
		return fmt.Sprintf("%d of %d writer txgs outside its spa_sync txgs: the last was %d, and it synced %d to %d (allowed: %d behind, %d ahead)",
			p.bad, p.judged, w.Txg, p.low, p.high, txgBehind, txgAhead)
	}
	if p.judged == txgCheckBlock {
		p.judged, p.bad = 0, 0
	}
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
