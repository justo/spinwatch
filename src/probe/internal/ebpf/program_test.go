//go:build linux && amd64

package ebpf

import (
	"maps"
	"strings"
	"testing"
)

const (
	vmWatched   = 7 // dataset id of device 50
	vmWatched2  = 8 // dataset id of device 51
	vmUnwatched = 99
)

func newWatchingVM(t *testing.T, countBytes bool) *kernelVM {
	vm := newKernelVM(t, countBytes)
	vm.put("watched_datasets", uint32(50), uint32(vmWatched))
	vm.put("watched_datasets", uint32(51), uint32(vmWatched2))
	vm.put("watched_pools", mustPoolKey("tank"), uint32(3))
	return vm
}

// on is an argument that reaches dev's superblock through depth pointers, each a struct's first field.
func (vm *kernelVM) on(dev uint32, depth int) uint64 {
	p := vm.alloc(le(dev))
	for range depth {
		p = vm.alloc(le(p))
	}
	return p
}

func (vm *kernelVM) commit(txg uint64) {
	vm.t.Helper()
	vm.enter("dmu_tx_commit", vm.alloc(append(make([]byte, 48), le(txg)...)))
}

func (vm *kernelVM) writers() map[uint64]uint64 {
	vm.t.Helper()
	out := map[uint64]uint64{}
	for k, c := range vmRows[spinwatchTxgWriterKey, spinwatchCounts](vm, "txg_writers") {
		if k.DatasetId != vmWatched || k.Proc.Tgid != 500 || cString(k.Proc.Comm[:]) != "worker" || k.Proc.StartNs != 5000 {
			vm.t.Errorf("writer row %+v", k)
		}
		out[k.Txg] = c.Events
	}
	return out
}

func (vm *kernelVM) want(what string, txgs map[uint64]uint64, drops map[Drop]uint64) {
	vm.t.Helper()
	if got := vm.writers(); !maps.Equal(got, txgs) {
		vm.t.Errorf("%s: commits per txg %v, want %v", what, got, txgs)
	}
	if got := counters[Drop](vm, "drops"); !maps.Equal(got, drops) {
		vm.t.Errorf("%s: drops %v, want %v", what, got, drops)
	}
	if left := vmRows[uint32, spinwatchZplCall](vm, "zpl_calls"); len(left) != 0 {
		vm.t.Errorf("%s: stash kept %v", what, left)
	}
}

// Each ZPL program must read the superblock of the argument the README names, and its return
// must close exactly the call it opened.
func TestZPLProgramsReadTheRightArgumentAndPairWithTheirReturn(t *testing.T) {
	args := map[Hook]struct{ position, depth int }{
		HookRead: {0, 3}, HookWrite: {0, 3}, HookCreate: {1, 1}, HookMkdir: {1, 1}, HookUnlink: {0, 1},
		HookRmdir: {0, 1}, HookRename: {1, 1}, HookSetattr: {1, 1}, HookLink: {1, 1}, HookSymlink: {1, 1},
		HookMmapWrite: {0, 4}, HookXattr: {3, 1}, HookFallocate: {0, 2}, HookClone: {2, 2},
		HookCopyRange: {2, 2}, HookPosixACL: {1, 1}, HookNFS4ACL: {3, 1}, HookTrustedXattr: {3, 1},
	}
	returns := map[Hook]hookSpec{}
	for _, part := range partHooks {
		for _, s := range part {
			returns[s.entry] = s
		}
	}
	for _, spec := range coreHooks {
		arg, ok := args[spec.hook]
		if !ok {
			if strings.HasPrefix(spec.program, "zpl_") {
				t.Errorf("%s: no argument to test", spec.program)
			}
			continue
		}
		t.Run(spec.program, func(t *testing.T) {
			vm := newWatchingVM(t, false)
			vm.setGate(1)
			regs := make([]uint64, 5)
			for i := range regs {
				regs[i] = vm.on(vmUnwatched, arg.depth)
			}
			regs[arg.position] = vm.on(50, arg.depth)
			vm.enter(spec.program, regs...)

			op := OpWrite
			if spec.hook == HookRead {
				op = OpRead
			}
			rows := vmRows[spinwatchActivityKey, spinwatchCounts](vm, "activity")
			key := spinwatchActivityKey{Proc: spinwatchProcess{StartNs: 5000, CgroupId: 72, Tgid: 500, Comm: [16]int8{'w', 'o', 'r', 'k', 'e', 'r'}},
				DatasetId: vmWatched, Op: uint32(op)}
			if len(rows) != 1 || rows[key].Events != 1 || rows[key].FirstNs == 0 {
				t.Fatalf("activity %+v", rows)
			}
			wantCalls := map[Hook]uint64{spec.hook: 1}
			ret, paired := returns[spec.hook]
			if stash := vmRows[uint32, spinwatchZplCall](vm, "zpl_calls"); paired != (stash[501].Hook == uint32(spec.hook)) {
				t.Fatalf("stash %v, has a return probe: %v", stash, paired)
			}
			if paired {
				vm.commit(100)
				var result int64
				if spec.hook == HookRead || spec.hook == HookWrite || spec.hook == HookCopyRange {
					result = 4096
				}
				vm.leave(ret.program, result)
				vm.want("after the return", map[uint64]uint64{100: 1}, map[Drop]uint64{})
				wantCalls[HookTxCommit], wantCalls[ret.hook] = 1, 1
			}
			if calls := counters[Hook](vm, "hook_calls"); !maps.Equal(calls, wantCalls) {
				t.Errorf("hook calls %v, want %v", calls, wantCalls)
			}
		})
	}
}

func TestOnlyASuccessfulWatchedCallIsAWriter(t *testing.T) {
	none, clean := map[uint64]uint64{}, map[Drop]uint64{}
	run := func(name string, txgs map[uint64]uint64, drops map[Drop]uint64, body func(vm *kernelVM)) {
		t.Run(name, func(t *testing.T) {
			vm := newWatchingVM(t, false)
			vm.setGate(1)
			body(vm)
			vm.want("at the end", txgs, drops)
		})
	}
	write := func(vm *kernelVM, dev uint32) { vm.enter("zpl_iter_write", vm.on(dev, 3)) }

	run("commits are counted per txg", map[uint64]uint64{100: 2, 102: 1}, clean, func(vm *kernelVM) {
		write(vm, 50)
		vm.commit(100)
		vm.commit(100)
		vm.commit(102)
		vm.leave("zpl_iter_write_return", 10)
	})
	for program, failure := range map[string]int64{"zpl_iter_write": -28, "zpl_iter_read": 0, "zpl_copy_file_range": 0,
		"zpl_remap_file_range": -95, "zpl_rmdir": -39, "zpl_mkdir": -17} {
		run("failed "+program, none, clean, func(vm *kernelVM) {
			sb := vm.on(50, 1)
			switch program {
			case "zpl_iter_write", "zpl_iter_read":
				sb = vm.on(50, 3)
			case "zpl_copy_file_range", "zpl_remap_file_range":
				sb = vm.on(50, 2)
			}
			vm.enter(program, sb, sb, sb)
			vm.commit(100)
			vm.leave(program+"_return", failure)
		})
	}
	run("commits outside a call", none, clean, func(vm *kernelVM) {
		vm.commit(100)
		write(vm, 50)
		vm.leave("zpl_iter_write_return", 10)
		vm.commit(101)
	})
	run("another thread's commit", none, clean, func(vm *kernelVM) {
		write(vm, 50)
		vm.runAs(500, 502, "worker")
		vm.commit(100)
		vm.runAs(500, 501, "worker")
		vm.leave("zpl_iter_write_return", 10)
	})
	run("an unwatched dataset", none, clean, func(vm *kernelVM) {
		write(vm, vmUnwatched)
		vm.commit(100)
		vm.leave("zpl_iter_write_return", 10)
	})
	run("a missed return is one loss, not the next call's writer", map[uint64]uint64{101: 1},
		map[Drop]uint64{DropRWCallUnpaired: 1}, func(vm *kernelVM) {
			write(vm, 50)
			vm.commit(100)
			vm.enter("zpl_unlink", vm.on(50, 1))
			vm.commit(101)
			vm.leave("zpl_unlink_return", 0)
		})
	run("a missed return before an unwatched call", none, map[Drop]uint64{DropMetaCallUnpaired: 1}, func(vm *kernelVM) {
		vm.enter("zpl_unlink", vm.on(50, 1))
		vm.commit(100)
		write(vm, vmUnwatched)
		vm.commit(101)
		vm.leave("zpl_iter_write_return", 10)
	})
	run("a copy that falls back credits its write", map[uint64]uint64{100: 1}, clean, func(vm *kernelVM) {
		vm.enter("zpl_copy_file_range", 0, 0, vm.on(50, 2))
		vm.enter("zpl_iter_read", vm.on(51, 3))
		vm.leave("zpl_iter_read_return", 10)
		write(vm, 50)
		vm.commit(100)
		vm.leave("zpl_iter_write_return", 10)
		vm.leave("zpl_copy_file_range_return", 10)
	})
	run("a copy's return does not close a nested write that missed its own", none, map[Drop]uint64{DropRWCallUnpaired: 1}, func(vm *kernelVM) {
		vm.enter("zpl_copy_file_range", 0, 0, vm.on(50, 2))
		write(vm, 50)
		vm.commit(100)
		vm.leave("zpl_copy_file_range_return", 10)
		write(vm, vmUnwatched)
	})
	run("a page fault inside a call leaves it open", map[uint64]uint64{100: 1}, clean, func(vm *kernelVM) {
		write(vm, 50)
		vm.enter("zpl_page_mkwrite", vm.on(51, 4))
		vm.commit(100)
		vm.leave("zpl_iter_write_return", 10)
	})
	run("the last txg of the window", map[uint64]uint64{100: 1, 163: 1}, clean, func(vm *kernelVM) {
		write(vm, 50)
		vm.commit(100)
		vm.commit(163)
		vm.leave("zpl_iter_write_return", 10)
	})
	run("txgs outside the window are a loss", map[uint64]uint64{100: 1}, map[Drop]uint64{DropCallTxgsFull: 1}, func(vm *kernelVM) {
		write(vm, 50)
		vm.commit(100)
		vm.commit(164)
		vm.commit(99)
		vm.leave("zpl_iter_write_return", 10)
	})
}

func TestFullStashReportsLossAndPreservesTheFirstWriter(t *testing.T) {
	vm := newWatchingVM(t, false)
	vm.setGate(1)
	vm.maps["zpl_calls"].max = 1
	file := vm.on(50, 3)
	vm.enter("zpl_iter_write", file)
	vm.commit(100)

	vm.runAs(500, 502, "worker")
	vm.enter("zpl_iter_write", file)
	vm.commit(101)
	vm.leave("zpl_iter_write_return", 10)

	vm.runAs(500, 501, "worker")
	vm.leave("zpl_iter_write_return", 10)
	vm.want("stash full", map[uint64]uint64{100: 1}, map[Drop]uint64{DropRWCallUnpaired: 1})
}

func TestTheWriterGateSeparatesGenerations(t *testing.T) {
	none := map[uint64]uint64{}
	vm := newWatchingVM(t, false)
	file := vm.on(50, 3)
	vm.enter("zpl_iter_write", file)
	vm.commit(100)
	vm.leave("zpl_iter_write_return", 10)
	vm.want("closed", none, map[Drop]uint64{})
	if calls := counters[Hook](vm, "hook_calls"); !maps.Equal(calls, map[Hook]uint64{HookWrite: 1}) {
		t.Errorf("closed gate counted %v, want only the entry", calls)
	}

	vm.setGate(1)
	vm.enter("zpl_iter_write", file)
	vm.commit(101)
	vm.setGate(2)
	vm.commit(102)
	vm.leave("zpl_iter_write_return", 10)
	vm.want("opened under an earlier generation", none, map[Drop]uint64{})

	vm.enter("zpl_iter_write", file)
	vm.commit(103)
	vm.setGate(3)
	vm.enter("zpl_iter_write", file)
	vm.commit(104)
	vm.leave("zpl_iter_write_return", 10)
	vm.want("over a stale generation's call", map[uint64]uint64{104: 1}, map[Drop]uint64{})
}

func TestBytesCountCompletedReadsAndWritesWithTheGateClosed(t *testing.T) {
	vm := newWatchingVM(t, true)
	file := vm.on(50, 3)
	for _, ret := range []int64{1 << 33, 5, 0, -5} {
		vm.enter("zpl_iter_read", file)
		vm.commit(100)
		vm.leave("zpl_iter_read_return", ret)
	}
	vm.enter("zpl_unlink", vm.on(50, 1))
	vm.want("bytes only", map[uint64]uint64{}, map[Drop]uint64{})
	rows := vmRows[spinwatchActivityKey, spinwatchCounts](vm, "bytes")
	for k, c := range rows {
		if len(rows) != 1 || k.Op != uint32(OpRead) || k.DatasetId != vmWatched || c.Events != 2 || c.Bytes != 1<<33+5 || c.FirstNs >= c.LastNs {
			t.Errorf("%+v: %+v", k, c)
		}
	}
	if len(rows) == 0 {
		t.Error("no bytes counted")
	}
}

func TestPoolProgramsFilterByWholeNameAndSkipEmbeddedBlocks(t *testing.T) {
	vm := newWatchingVM(t, false)
	longest := strings.Repeat("p", maxPoolName)
	vm.put("watched_pools", mustPoolKey(longest), uint32(4))
	spa := func(name string) uint64 { return vm.alloc(append([]byte(name), make([]byte, 256-len(name))...)) }
	block := func(prop uint64) uint64 { return vm.alloc(append(make([]byte, 48), le(prop)...)) }

	for _, name := range []string{"tank", "tank2", "tan", longest, longest + "p", longest + "pp"} {
		vm.enter("zio_read", 0, spa(name), block(1<<38|1<<40))
		vm.enter("spa_sync", spa(name), 77)
	}
	vm.enter("zio_read", 0, spa("tank"), block(1<<39))
	vm.enter("zio_read", 0, spa("tank"), 0) // an unreadable block pointer

	reads := map[uint32]uint64{}
	for k, c := range vmRows[spinwatchDiskReadKey, spinwatchCounts](vm, "disk_reads") {
		reads[k.PoolId] = c.Events
	}
	if want := map[uint32]uint64{3: 1, 4: 1}; !maps.Equal(reads, want) {
		t.Errorf("reads by pool id %v, want %v", reads, want)
	}
	syncs := vmRows[spinwatchTxgKey, spinwatchCounts](vm, "txg_syncs")
	if len(syncs) != 2 || syncs[spinwatchTxgKey{Txg: 77, PoolId: 3}].Events != 1 || syncs[spinwatchTxgKey{Txg: 77, PoolId: 4}].Events != 1 {
		t.Errorf("syncs %+v", syncs)
	}
	if drops := counters[Drop](vm, "drops"); !maps.Equal(drops, map[Drop]uint64{DropPoolNameTooLong: 4}) {
		t.Errorf("drops %v", drops)
	}
}

func TestAFullOrMissingBufferIsADropAndKeepsKnownKeys(t *testing.T) {
	vm := newWatchingVM(t, false)
	vm.maps["activity"].inner.max = 1
	file := vm.on(50, 3)
	vm.enter("zpl_iter_read", file)
	vm.enter("zpl_iter_write", file)
	vm.enter("zpl_iter_read", file)
	for k, c := range vmRows[spinwatchActivityKey, spinwatchCounts](vm, "activity") {
		if k.Op != uint32(OpRead) || c.Events != 2 {
			t.Errorf("%+v: %+v", k, c)
		}
	}
	vm.maps["activity"].inner = nil
	vm.enter("zpl_iter_read", file)
	if drops := counters[Drop](vm, "drops"); !maps.Equal(drops, map[Drop]uint64{DropActivityFull: 1, DropNoBuffer: 1}) {
		t.Errorf("drops %v", drops)
	}
}

func TestTheExecProgramKeepsArgvInsideItsArea(t *testing.T) {
	vm := newWatchingVM(t, false)
	exec := func(argv string) (spinwatchExecRecord, []string, bool) {
		t.Helper()
		vm.user = vm.alloc([]byte(argv))
		vm.runAs(500, 501, "tool")
		vm.run("sched_process_exec", 0)
		rows := vmRows[spinwatchExecKey, spinwatchExecRecord](vm, "execs")
		rec, ok := rows[spinwatchExecKey{StartNs: 5000, Tgid: 500}]
		if !ok || len(rows) != 1 || cString(rec.Comm[:]) != "tool" || rec.CgroupId != 72 {
			t.Fatalf("execs %+v", rows)
		}
		args, truncated := decodeArgv(rec.Argv[:], rec.ArgvLen, rec.ArgvArea)
		return rec, args, truncated
	}
	long := "tool\x00" + strings.Repeat("a", 300) + "\x00"
	first, args, truncated := exec(long)
	if first.ArgvLen != argvLen || int(first.ArgvArea) != len(long) || !truncated || len(args) != 1 || args[0] != "tool" {
		t.Errorf("long argv: read %d of %d, %q truncated=%v", first.ArgvLen, first.ArgvArea, args, truncated)
	}
	// The same process execs again before a drain: the record is reused, its old argv is not.
	second, args, truncated := exec("tool\x00-v\x00")
	if second.Execs != 2 || second.FirstNs != first.FirstNs || truncated || strings.Join(args, " ") != "tool -v" {
		t.Errorf("second exec: %d execs, %q truncated=%v", second.Execs, args, truncated)
	}
	if third, args, _ := exec(""); third.ArgvLen != 0 || len(args) != 0 {
		t.Errorf("no argv: read %d, %q", third.ArgvLen, args)
	}
}
