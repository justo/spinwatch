package ebpf

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/procstat"
)

func TestStatStartTicksSurvivesAHostileComm(t *testing.T) {
	// Field 22 is 4242; comm holds a space and a ')' to trip naive splitting.
	stat := "77 (a b) c) S 1 77 77 0 -1 4194560 100 0 0 0 0 0 0 0 20 0 1 0 4242 1000 10 18446744073709551615"
	got, err := procstat.StartTicks(stat)
	if err != nil || got != 4242 {
		t.Errorf("got %d, %v", got, err)
	}
	if _, err := procstat.StartTicks("77 (x) S 1 2"); err == nil {
		t.Error("short stat accepted")
	}
}

func TestReadSelfProcReadsThisProcess(t *testing.T) {
	self, err := readSelfProc()
	if err != nil {
		t.Skipf("no /proc: %v", err)
	}
	if self.tgid != uint32(os.Getpid()) || self.comm == "" || self.startTicks == 0 || len(self.argv) == 0 {
		t.Errorf("%+v", self)
	}
}

func TestKeptArgvIsWhatADrainMakesOfTheKernelsCut(t *testing.T) {
	long := strings.Repeat("x", 300)
	got := keptArgv([]byte("prog\x00--password=hunter2\x00" + long + "\x00"))
	if len(got) != 2 || got[0] != "prog" || strings.Contains(got[1], "hunter2") {
		t.Fatalf("%q, want the cut-off last argument dropped and the password masked", got)
	}
}

func TestCheckSelfExec(t *testing.T) {
	self := selfProc{tgid: 10, comm: "probe", startTicks: 500, argv: []string{"/probe", "--x"}}
	good := Exec{Process: Process{TGID: 10, Comm: "probe", StartBoot: 5_000_000_000}, Argv: []string{"/probe", "--x"}, Execs: 1}
	if err := checkSelfExec([]Exec{{Process: Process{TGID: 9}}, good}, self); err != nil {
		t.Errorf("good row: %v", err)
	}
	bad := map[string]func(e *Exec){
		"comm":  func(e *Exec) { e.Comm = "prob" },
		"start": func(e *Exec) { e.StartBoot += 10_000_000 },
		"argv":  func(e *Exec) { e.Argv = []string{"/probe"} },
		"execs": func(e *Exec) { e.Execs = 2 },
	}
	for name, mutate := range bad {
		e := good
		mutate(&e)
		if err := checkSelfExec([]Exec{e}, self); err == nil || !strings.Contains(err.Error(), name) {
			t.Errorf("%s: %v", name, err)
		}
	}
	leaky := good
	leaky.Argv = []string{"/probe", "--token=hunter2"}
	if err := checkSelfExec([]Exec{leaky}, self); err == nil || strings.Contains(err.Error(), "hunter2") {
		t.Errorf("an argv mismatch must not print argv: %v", err)
	}
	if err := checkSelfExec(nil, self); err == nil {
		t.Error("no row accepted")
	}
}

func TestDevCheck(t *testing.T) {
	zfs := map[Dev]bool{{0, 50}: true}
	busy := Snapshot{HookCalls: map[Hook]uint64{HookRead: 3}, DevSample: Dev{0, 99}}

	var quiet DevCheck
	for range 2 * devCheckBusyDrains {
		if got := quiet.Observe(Snapshot{DevSample: Dev{0, 99}}, zfs); got != CheckPending {
			t.Fatalf("no ZPL calls: %s", got)
		}
	}

	var c DevCheck
	if got := c.Observe(busy, zfs); got != CheckPending {
		t.Fatalf("first miss: %s", got)
	}
	hit := busy
	hit.DevSample = Dev{0, 50}
	if got := c.Observe(hit, zfs); got != CheckConfirmed {
		t.Fatalf("match: %s", got)
	}
	if got := c.Observe(busy, zfs); got != CheckConfirmed {
		t.Errorf("confirmed is final, got %s", got)
	}

	var never DevCheck
	var got CheckResult
	for range devCheckBusyDrains {
		got = never.Observe(busy, zfs)
	}
	if got != CheckFailed {
		t.Errorf("after %d busy drains with no match: %s", devCheckBusyDrains, got)
	}
}

func TestDevCheckUsesActivityWhenAnotherMountOverwritesTheSample(t *testing.T) {
	watched := Dev{0, 300}
	other := Dev{0, 301}
	mounts := map[Dev]bool{watched: true}
	snap := Snapshot{DevSample: other, HookCalls: map[Hook]uint64{HookRead: 3}}
	var check DevCheck
	snap.Activity = []Activity{{Dataset: Dataset{Dev: other, Name: "pool2/media"}}}
	if got := check.Observe(snap, mounts); got != CheckPending {
		t.Fatalf("activity for a device outside mountinfo: %s", got)
	}
	snap.Activity = append(snap.Activity, Activity{Dataset: Dataset{Dev: watched, Name: "tank/ebpftest"}})
	if got := check.Observe(snap, mounts); got != CheckConfirmed {
		t.Errorf("matched activity with an unrelated sample: %s", got)
	}
}

func writers(pool string, txgs ...uint64) []TxgWriter {
	var out []TxgWriter
	for _, txg := range txgs {
		out = append(out, TxgWriter{Dataset: Dataset{Name: pool + "/ds"}, Txg: txg})
	}
	return out
}

func repeat(txg uint64, n int) []uint64 {
	out := make([]uint64, n)
	for i := range out {
		out[i] = txg
	}
	return out
}

func observe(c *TxgCheck, s Snapshot) (CheckResult, Snapshot) {
	r, _ := c.Observe(&s)
	return r, s
}

func syncOf(pool string, txg uint64) []TxgSync { return []TxgSync{{Pool: pool, Txg: txg}} }

func TestTxgCheckJudgesEachPoolInBlocks(t *testing.T) {
	var c TxgCheck
	if got, _ := observe(&c, Snapshot{TxgWriters: writers("tank", repeat(101, 10)...)}); got != CheckPending {
		t.Fatalf("no sync seen yet: %s", got)
	}
	// The rows that came before the first sync are judged once it comes.
	got, s := observe(&c, Snapshot{TxgSyncs: syncOf("tank", 100), TxgWriters: writers("tank", 102, 103, 104, 95, 101, 102, 102, 103, 103, 104)})
	if got != CheckConfirmed || !s.TxgWriters[0].Verified {
		t.Fatalf("20 plausible rows: %s, verified %v", got, s.TxgWriters[0].Verified)
	}

	// A pool watched later is judged on its own; its rows are not verified by tank's.
	got, s = observe(&c, Snapshot{TxgSyncs: syncOf("pool2", 7000), TxgWriters: writers("pool2", 7001)})
	if got != CheckPending || s.TxgWriters[0].Verified {
		t.Errorf("new pool: %s, verified %v", got, s.TxgWriters[0].Verified)
	}
	got, _ = observe(&c, Snapshot{TxgWriters: writers("pool2", repeat(0xffff8881_00000000, 19)...)})
	if got != CheckFailed {
		t.Errorf("garbage txgs on a second pool after the first confirmed: %s", got)
	}
	if got, why := c.Observe(&Snapshot{}); got != CheckFailed || !strings.Contains(why, "pool2") {
		t.Errorf("failure is final and names the pool: %s %q", got, why)
	}
}

func TestTxgCheckKeepsJudgingAfterConfirming(t *testing.T) {
	var c TxgCheck
	observe(&c, Snapshot{TxgSyncs: syncOf("tank", 100), TxgWriters: writers("tank", repeat(101, 20)...)})
	if got, _ := observe(&c, Snapshot{TxgSyncs: syncOf("tank", 110), TxgWriters: writers("tank", repeat(5000, 20)...)}); got != CheckFailed {
		t.Errorf("a later block out of range: %s", got)
	}
}

func TestTxgCheckRejectsTxgZeroAndAnotherPoolsTxgs(t *testing.T) {
	var zero TxgCheck
	if got, _ := observe(&zero, Snapshot{TxgSyncs: syncOf("tank", 30), TxgWriters: writers("tank", repeat(0, 20)...)}); got != CheckFailed {
		t.Errorf("txg 0: %s", got)
	}
	var other TxgCheck
	observe(&other, Snapshot{TxgSyncs: syncOf("pool2", 100)})
	if got, _ := observe(&other, Snapshot{TxgWriters: writers("tank", repeat(5, 30)...)}); got != CheckPending {
		t.Errorf("writers judged against another pool's txgs: %s", got)
	}
}

func TestUseEBPF(t *testing.T) {
	if ok, why := UseEBPF(Report{Verdict: VerdictFailed, Reason: "load: x"}, CheckPending); ok || !strings.Contains(why, "load: x") {
		t.Error("failed open used")
	}
	if ok, _ := UseEBPF(Report{}, CheckPending); ok {
		t.Error("zero report used")
	}
	if ok, _ := UseEBPF(Report{Verdict: VerdictOK}, CheckFailed); ok {
		t.Error("failed dev check used")
	}
	for _, v := range []Verdict{VerdictOK, VerdictPartial} {
		if ok, _ := UseEBPF(Report{Verdict: v}, CheckPending); !ok {
			t.Errorf("%s not used", v)
		}
	}
	if err := (&OpenError{Report: Report{Reason: "r"}, Err: os.ErrPermission}); !errors.Is(err, os.ErrPermission) {
		t.Error("OpenError does not unwrap")
	}
}
