package ebpf

import (
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
)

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

func observe(c *TxgCheck, s Snapshot) (string, Snapshot) {
	_, why := c.Observe(&s)
	return why, s
}

func syncOf(pool string, txg uint64) []TxgSync { return []TxgSync{{Pool: pool, Txg: txg}} }

func verified(rows []TxgWriter) []bool {
	out := make([]bool, len(rows))
	for i, r := range rows {
		out[i] = r.Verified
	}
	return out
}

func TestTxgCheckVerifiesEachRowAgainstItsPoolsSyncs(t *testing.T) {
	var c TxgCheck
	why, s := observe(&c, Snapshot{TxgSyncs: syncOf("tank", 100), TxgWriters: writers("tank", 101, 103, 36, 0, 104)})
	if want := []bool{true, true, true, false, false}; why != "" || !slices.Equal(verified(s.TxgWriters), want) {
		t.Fatalf("%q: verified %v, want %v", why, verified(s.TxgWriters), want)
	}
	var behind TxgCheck
	if why, s := observe(&behind, Snapshot{TxgSyncs: syncOf("tank", 100), TxgWriters: writers("tank", 35)}); why != "" || s.TxgWriters[0].Verified {
		t.Errorf("txg 65 behind the sync: %q, verified %v", why, s.TxgWriters[0].Verified)
	}
	// A pool's first rows are verified on their own; no other pool has to have proved anything.
	why, s = observe(&c, Snapshot{TxgSyncs: syncOf("pool2", 7000), TxgWriters: writers("pool2", 7001)})
	if why != "" || !s.TxgWriters[0].Verified {
		t.Errorf("first row on pool2: %q, verified %v", why, s.TxgWriters[0].Verified)
	}
	// Judged against its own pool only.
	_, s = observe(&c, Snapshot{TxgWriters: writers("pool2", 101)})
	if s.TxgWriters[0].Verified {
		t.Error("pool2 row verified against tank's syncs")
	}
}

func TestTxgCheckHoldsRowsUntilThePoolsFirstSync(t *testing.T) {
	var c TxgCheck
	first := Snapshot{TxgSyncs: syncOf("tank", 100), TxgWriters: append(writers("pool2", 51, 52), writers("tank", 101)...)}
	lost, why := c.Observe(&first)
	if lost != 0 || why != "" || len(first.TxgWriters) != 1 || first.TxgWriters[0].Dataset.Pool() != "tank" {
		t.Fatalf("lost %d, %q, emitted %v: want only tank's row, pool2's held", lost, why, first.TxgWriters)
	}
	s := Snapshot{TxgWriters: writers("pool2", repeat(53, txgCheckWaiting)...)}
	if lost, _ := c.Observe(&s); lost != 2 || len(s.TxgWriters) != 0 {
		t.Fatalf("held past its cap: lost %d, emitted %d rows", lost, len(s.TxgWriters))
	}
	s = Snapshot{TxgSyncs: syncOf("pool2", 51), TxgWriters: writers("pool2", 54)}
	c.Observe(&s)
	if len(s.TxgWriters) != txgCheckWaiting+1 || slices.Contains(verified(s.TxgWriters), false) {
		t.Errorf("released %d rows, want %d all verified", len(s.TxgWriters), txgCheckWaiting+1)
	}
}

func TestTxgCheckFailsABlockTooOftenOutOfRange(t *testing.T) {
	var c TxgCheck
	block := append(repeat(5000, 2), repeat(101, 18)...) // 10%: tolerated
	if why, s := observe(&c, Snapshot{TxgSyncs: syncOf("tank", 100), TxgWriters: writers("tank", block...)}); why != "" || s.TxgWriters[0].Verified {
		t.Fatalf("2 of 20 out of range: %q", why)
	}
	if why, _ := observe(&c, Snapshot{TxgWriters: writers("tank", append(repeat(101, 10), repeat(5000, 2)...)...)}); why != "" {
		t.Fatalf("2 bad in a new block: %q", why)
	}
	// The 3rd bad row of a block fails it at once, without waiting for the block to fill.
	if why, _ := observe(&c, Snapshot{TxgWriters: writers("tank", 5000)}); !strings.Contains(why, "pool tank: 3 of 13") {
		t.Fatalf("3rd bad row: %q", why)
	}
	if lost, why := c.Observe(&Snapshot{TxgSyncs: syncOf("pool2", 1), TxgWriters: writers("pool2", 2)}); lost != 0 || !strings.Contains(why, "pool tank") {
		t.Errorf("failure is final: %q", why)
	}
}

func TestTxgCheckRetainForgetsAnUnwatchedPoolsSyncs(t *testing.T) {
	var c TxgCheck
	observe(&c, Snapshot{TxgSyncs: append(syncOf("tank", 100), syncOf("pool2", 50)...)})
	c.Retain([]string{"pool2"})
	// tank was unwatched while its txgs moved on: its rows wait for a fresh sync instead of failing.
	if why, s := observe(&c, Snapshot{TxgWriters: writers("tank", repeat(400, 5)...)}); why != "" || len(s.TxgWriters) != 0 {
		t.Fatalf("re-watched tank judged against its old sync: %q, %d emitted", why, len(s.TxgWriters))
	}
	if why, s := observe(&c, Snapshot{TxgSyncs: syncOf("tank", 399)}); why != "" || len(s.TxgWriters) != 5 || slices.Contains(verified(s.TxgWriters), false) {
		t.Errorf("after tank's fresh sync: %q, verified %v", why, verified(s.TxgWriters))
	}
}

func TestTxgCheckFollowsAPoolRecreatedUnderItsOldName(t *testing.T) {
	var c TxgCheck
	observe(&c, Snapshot{TxgSyncs: []TxgSync{{Pool: "tank", Txg: 5000}}, TxgWriters: writers("tank/a", 5001)})
	for txg := uint64(12); txg < 40; txg++ {
		why, snap := observe(&c, Snapshot{TxgSyncs: []TxgSync{{Pool: "tank", Txg: txg}}, TxgWriters: writers("tank/a", txg+1)})
		if why != "" || len(snap.TxgWriters) != 1 || !snap.TxgWriters[0].Verified {
			t.Fatalf("txg %d of the new pool: failed %q, rows %+v", txg, why, snap.TxgWriters)
		}
	}
}

func TestTxgCheckJudgesRowsByEverySyncTheirDrainCovers(t *testing.T) {
	syncs := func(from, to uint64) (out []TxgSync) {
		for txg := from; txg <= to; txg++ {
			out = append(out, TxgSync{Pool: "tank", Txg: txg})
		}
		return out
	}
	for name, tt := range map[string]struct {
		syncs    []TxgSync
		good     []uint64
		tooEarly uint64
		tooLate  uint64
	}{
		"a slow drain":                {syncs(1001, 1200), []uint64{936, 1001, 1100, 1203}, 935, 1204},
		"a pool recreated in between": {append(syncs(1001, 1002), syncs(4, 6)...), []uint64{1, 5, 9, 1003, 1005}, 0, 1006},
		"no sync":                     {nil, []uint64{936, 1003}, 935, 1004},
	} {
		t.Run(name, func(t *testing.T) {
			var c TxgCheck
			observe(&c, Snapshot{TxgSyncs: syncs(1000, 1000)})
			why, snap := observe(&c, Snapshot{TxgSyncs: tt.syncs, TxgWriters: writers("tank", append(slices.Clone(tt.good), tt.tooEarly, tt.tooLate)...)})
			if why != "" || len(snap.TxgWriters) != len(tt.good)+2 {
				t.Fatalf("failed %q with rows %+v", why, snap.TxgWriters)
			}
			for i, w := range snap.TxgWriters {
				if want := i < len(tt.good); w.Verified != want {
					t.Errorf("txg %d verified %v, want %v", w.Txg, w.Verified, want)
				}
			}
		})
	}
}

func TestTxgCheckRejectsTxgZeroAndAnotherPoolsTxgs(t *testing.T) {
	var zero TxgCheck
	if why, _ := observe(&zero, Snapshot{TxgSyncs: syncOf("tank", 30), TxgWriters: writers("tank", repeat(0, 20)...)}); why == "" {
		t.Error("txg 0 passed")
	}
	var other TxgCheck
	observe(&other, Snapshot{TxgSyncs: syncOf("pool2", 100)})
	if why, s := observe(&other, Snapshot{TxgWriters: writers("tank", repeat(5, 30)...)}); why != "" || len(s.TxgWriters) != 0 {
		t.Errorf("writers judged against another pool's txgs: %q, %d emitted", why, len(s.TxgWriters))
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
