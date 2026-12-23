//go:build 386 || amd64

package ebpf

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"testing"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/asm"
	"github.com/cilium/ebpf/btf"
	"golang.org/x/sys/unix"
)

func TestGoEnumsMirrorTheC(t *testing.T) {
	hooks := map[Hook]spinwatchHook{
		HookRead: spinwatchHookHOOK_READ, HookWrite: spinwatchHookHOOK_WRITE,
		HookCreate: spinwatchHookHOOK_CREATE, HookMkdir: spinwatchHookHOOK_MKDIR,
		HookUnlink: spinwatchHookHOOK_UNLINK, HookRmdir: spinwatchHookHOOK_RMDIR,
		HookRename: spinwatchHookHOOK_RENAME, HookSetattr: spinwatchHookHOOK_SETATTR,
		HookLink: spinwatchHookHOOK_LINK, HookSymlink: spinwatchHookHOOK_SYMLINK,
		HookMmapWrite: spinwatchHookHOOK_MMAP_WRITE, HookZioRead: spinwatchHookHOOK_ZIO_READ,
		HookSpaSync: spinwatchHookHOOK_SPA_SYNC, HookExec: spinwatchHookHOOK_EXEC,
		HookReadReturn: spinwatchHookHOOK_READ_RETURN, HookWriteReturn: spinwatchHookHOOK_WRITE_RETURN,
		HookTxCommit: spinwatchHookHOOK_TX_COMMIT, HookCreateReturn: spinwatchHookHOOK_CREATE_RETURN,
		HookMkdirReturn: spinwatchHookHOOK_MKDIR_RETURN, HookUnlinkReturn: spinwatchHookHOOK_UNLINK_RETURN,
		HookRmdirReturn: spinwatchHookHOOK_RMDIR_RETURN, HookRenameReturn: spinwatchHookHOOK_RENAME_RETURN,
		HookSetattrReturn: spinwatchHookHOOK_SETATTR_RETURN, HookLinkReturn: spinwatchHookHOOK_LINK_RETURN,
		HookSymlinkReturn: spinwatchHookHOOK_SYMLINK_RETURN,
		HookXattr:         spinwatchHookHOOK_XATTR, HookFallocate: spinwatchHookHOOK_FALLOCATE, HookClone: spinwatchHookHOOK_CLONE,
		HookXattrReturn: spinwatchHookHOOK_XATTR_RETURN, HookFallocateReturn: spinwatchHookHOOK_FALLOCATE_RETURN,
		HookCloneReturn: spinwatchHookHOOK_CLONE_RETURN,
		HookCopyRange:   spinwatchHookHOOK_COPY_RANGE, HookPosixACL: spinwatchHookHOOK_POSIX_ACL,
		HookNFS4ACL: spinwatchHookHOOK_NFS4ACL, HookTrustedXattr: spinwatchHookHOOK_TRUSTED_XATTR,
		HookCopyRangeReturn: spinwatchHookHOOK_COPY_RANGE_RETURN, HookPosixACLReturn: spinwatchHookHOOK_POSIX_ACL_RETURN,
		HookNFS4ACLReturn: spinwatchHookHOOK_NFS4ACL_RETURN, HookTrustedXattrReturn: spinwatchHookHOOK_TRUSTED_XATTR_RETURN,
		hookCount: spinwatchHookHOOK_COUNT,
	}
	for g, c := range hooks {
		if uint32(g) != uint32(c) {
			t.Errorf("hook %s = %d, C says %d", g, g, c)
		}
	}
	drops := map[Drop]spinwatchDrop{
		DropActivityFull: spinwatchDropDROP_ACTIVITY_FULL, DropDiskReadsFull: spinwatchDropDROP_DISK_READS_FULL,
		DropTxgSyncsFull: spinwatchDropDROP_TXG_SYNCS_FULL, DropExecsFull: spinwatchDropDROP_EXECS_FULL,
		DropBytesFull: spinwatchDropDROP_BYTES_FULL, DropTxgWritersFull: spinwatchDropDROP_TXG_WRITERS_FULL,
		DropNoBuffer: spinwatchDropDROP_NO_BUFFER, DropPoolNameTooLong: spinwatchDropDROP_POOL_NAME_TOO_LONG,
		DropRWCallUnpaired: spinwatchDropDROP_RW_CALL_UNPAIRED, DropMetaCallUnpaired: spinwatchDropDROP_META_CALL_UNPAIRED,
		DropCallTxgsFull: spinwatchDropDROP_CALL_TXGS_FULL, dropCount: spinwatchDropDROP_COUNT,
	}
	for g, c := range drops {
		if uint32(g) != uint32(c) {
			t.Errorf("drop %s = %d, C says %d", g, g, c)
		}
	}
	if uint32(OpRead) != uint32(spinwatchOpOP_READ) || uint32(OpWrite) != uint32(spinwatchOpOP_WRITE) {
		t.Error("ops differ from the C")
	}
	if len(spinwatchExecRecord{}.Argv) != argvLen {
		t.Errorf("argv buffer is %d bytes, Go assumes %d", len(spinwatchExecRecord{}.Argv), argvLen)
	}
}

// TestObjectMatchesTheGoTwins reads the committed object, so a C change that was not
// regenerated, or a layout the Go side would misread, fails here rather than on a NAS.
func TestObjectMatchesTheGoTwins(t *testing.T) {
	spec, err := loadSpinwatch()
	if err != nil {
		t.Fatal(err)
	}
	streams := []struct {
		name      string
		inner     ebpf.MapType
		key, elem any
	}{
		{"activity", ebpf.PerCPUHash, spinwatchActivityKey{}, spinwatchCounts{}},
		{"disk_reads", ebpf.PerCPUHash, spinwatchDiskReadKey{}, spinwatchCounts{}},
		{"txg_syncs", ebpf.PerCPUHash, spinwatchTxgKey{}, spinwatchCounts{}},
		{"bytes", ebpf.PerCPUHash, spinwatchActivityKey{}, spinwatchCounts{}},
		{"txg_writers", ebpf.PerCPUHash, spinwatchTxgWriterKey{}, spinwatchCounts{}},
		{"execs", ebpf.Hash, spinwatchExecKey{}, spinwatchExecRecord{}},
	}
	for _, s := range streams {
		m := spec.Maps[s.name]
		if m == nil || m.Type != ebpf.ArrayOfMaps || m.MaxEntries != 1 || m.InnerMap == nil {
			t.Errorf("%s: %+v", s.name, m)
			continue
		}
		in := m.InnerMap
		if in.Type != s.inner || in.Flags&unix.BPF_F_NO_PREALLOC == 0 {
			t.Errorf("%s inner: type %s flags %#x", s.name, in.Type, in.Flags)
		}
		if int(in.KeySize) != binary.Size(s.key) || int(in.ValueSize) != binary.Size(s.elem) {
			t.Errorf("%s inner: key %d value %d, Go twins %d %d",
				s.name, in.KeySize, in.ValueSize, binary.Size(s.key), binary.Size(s.elem))
		}
		if got := StreamCapacity[Stream(s.name)]; int(in.MaxEntries) != got {
			t.Errorf("%s inner holds %d keys, StreamCapacity says %d", s.name, in.MaxEntries, got)
		}
	}
	for _, name := range []string{"watched_datasets", "watched_pools", "writer_control"} {
		if m := spec.Maps[name]; m == nil || m.Flags&unix.BPF_F_RDONLY_PROG == 0 {
			t.Errorf("%s is writable by programs", name)
		}
	}
	if k := spec.Maps["watched_pools"].KeySize; k != poolNameLen {
		t.Errorf("watched_pools key %d bytes, Go writes %d", k, poolNameLen)
	}
	for _, name := range []string{"hook_calls", "drops"} {
		if m := spec.Maps[name]; m.Type != ebpf.PerCPUArray {
			t.Errorf("%s: %s", name, m.Type)
		}
	}
	if n := spec.Maps["hook_calls"].MaxEntries; n != uint32(hookCount) {
		t.Errorf("hook_calls has %d slots, want %d", n, hookCount)
	}
	if n := spec.Maps["drops"].MaxEntries; n != uint32(dropCount) {
		t.Errorf("drops has %d slots, want %d", n, dropCount)
	}

	for _, g := range loadPlan([]Unit{UnitBytes, UnitTxgWriters}) {
		for _, p := range g.programs {
			if spec.Programs[p] == nil {
				t.Errorf("load group %s names program %q, which the object lacks", g.name, p)
			}
		}
	}
	if n := len(spinwatchZplCall{}.TxgCommits); n != 64 {
		t.Errorf("zpl_calls retains %d TXG counts, want 64", n)
	}
	if m := spec.Maps["zpl_calls"]; m == nil || m.Type != ebpf.Hash || m.MaxEntries != 8192 || m.Flags&unix.BPF_F_NO_PREALLOC != 0 {
		t.Fatalf("zpl_calls must report capacity failures without evicting live calls: %+v", m)
	}
	if k, v := spec.Maps["zpl_calls"].KeySize, spec.Maps["zpl_calls"].ValueSize; k != 4 || int(v) != binary.Size(spinwatchZplCall{}) {
		t.Errorf("zpl_calls key %d value %d, Go twin %d", k, v, binary.Size(spinwatchZplCall{}))
	}
	for _, v := range []string{"count_bytes"} {
		if spec.Variables[v] == nil {
			t.Errorf("unit switch %s missing", v)
		}
	}
}

func TestObjectOnlyCallsSensorHelpers(t *testing.T) {
	spec, err := loadSpinwatch()
	if err != nil {
		t.Fatal(err)
	}
	userReads := 0
	for name, program := range spec.Programs {
		exec := name == "sched_process_exec"
		want := ebpf.Kprobe
		if exec {
			want = ebpf.RawTracepoint
		}
		if program.Type != want {
			t.Errorf("%s: program type %s, want %s", name, program.Type, want)
		}
		for i, ins := range program.Instructions {
			if ins.OpCode.JumpOp() != asm.Call {
				continue
			}
			if !ins.IsBuiltinCall() {
				t.Errorf("%s[%d]: unexpected non-helper call %v", name, i, ins)
				continue
			}
			switch helper := asm.BuiltinFunc(ins.Constant); helper {
			case asm.FnMapLookupElem, asm.FnMapUpdateElem, asm.FnMapDeleteElem,
				asm.FnKtimeGetNs, asm.FnGetCurrentPidTgid, asm.FnGetCurrentCgroupId,
				asm.FnGetCurrentTask, asm.FnGetCurrentTaskBtf,
				asm.FnProbeReadKernel, asm.FnProbeReadKernelStr:
			case asm.FnProbeReadUser:
				userReads++
				if !exec {
					t.Errorf("%s[%d]: only the exec hook may read user memory", name, i)
				}
			default:
				t.Errorf("%s[%d]: unexpected helper %s", name, i, helper)
			}
		}
	}
	if userReads != 1 {
		t.Errorf("found %d user memory read sites, want one for argv", userReads)
	}
}

func TestReturnProbeFrameOffsets(t *testing.T) {
	spec, err := loadSpinwatch()
	if err != nil {
		t.Fatal(err)
	}
	const maxStack = 512
	for _, group := range partHooks {
		for _, hook := range group {
			if hook.kind != kretprobe {
				continue
			}
			insns := spec.Programs[hook.program].Instructions
			for i, ins := range insns {
				if (ins.Src == asm.RFP || ins.Dst == asm.RFP) && ins.Offset < -maxStack {
					t.Errorf("%s: frame pointer offset exceeds %d bytes: %v", hook.program, maxStack, ins)
				}
				if i > 0 && ins.OpCode == asm.Add.Imm(asm.R0, 0).OpCode && ins.Constant < -maxStack {
					base := insns[i-1]
					if base.OpCode == asm.Mov.Reg(asm.R0, asm.RFP).OpCode && base.Src == asm.RFP && base.Dst == ins.Dst {
						t.Errorf("%s: stack base exceeds %d bytes: %v", hook.program, maxStack, ins)
					}
				}
			}
		}
	}
}

// The verifier rejects a load through bpf_get_current_task()'s result (a plain number to it), but
// only a privileged load shows that; this follows the result through the committed object instead.
func TestNoProgramDereferencesTheCurrentTask(t *testing.T) {
	spec, err := loadSpinwatch()
	if err != nil {
		t.Fatal(err)
	}
	for name, p := range spec.Programs {
		if err := derefsCurrentTask(p.Instructions); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func derefsCurrentTask(insns asm.Instructions) error {
	var task [11]bool
	stack := map[int16]bool{}
	for i, ins := range insns {
		op := ins.OpCode
		switch {
		case ins.IsBuiltinCall() || op.JumpOp() == asm.Call:
			for r := asm.R0; r <= asm.R5; r++ {
				task[r] = false
			}
			task[asm.R0] = ins.IsBuiltinCall() && ins.Constant == int64(asm.FnGetCurrentTask)
		case op.Class() == asm.LdXClass:
			if task[ins.Src] {
				return fmt.Errorf("instruction %d (%v) loads through bpf_get_current_task()'s result", i, ins)
			}
			task[ins.Dst] = ins.Src == asm.RFP && stack[ins.Offset]
		case op.Class() == asm.StXClass:
			if task[ins.Dst] {
				return fmt.Errorf("instruction %d (%v) stores through bpf_get_current_task()'s result", i, ins)
			}
			if ins.Dst == asm.RFP {
				stack[ins.Offset] = task[ins.Src]
			}
		case op.Class() == asm.StClass && ins.Dst == asm.RFP:
			stack[ins.Offset] = false
		case op.Class().IsALU() && op.ALUOp() == asm.Mov:
			task[ins.Dst] = op.Source() == asm.RegSource && task[ins.Src]
		case op.Class().IsALU():
			// Arithmetic on the task pointer keeps it one; on anything else it stays not one.
		case op.Class() == asm.LdClass:
			task[ins.Dst] = false
		}
	}
	return nil
}

// TestKernelHasEveryDeclaredField checks kernel.h against this machine's kernel BTF, as the
// loader's CO-RE relocation will. It needs only the world-readable /sys/kernel/btf/vmlinux.
func TestKernelHasEveryDeclaredField(t *testing.T) {
	kernel, err := btf.LoadKernelSpec()
	if errors.Is(err, os.ErrNotExist) || errors.Is(err, btf.ErrNotSupported) {
		t.Skipf("no kernel BTF: %v", err)
	}
	if err != nil {
		t.Fatal(err)
	}
	obj, err := btf.LoadSpecFromReader(bytes.NewReader(_SpinwatchBytes))
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"super_block", "inode", "dentry", "file", "kiocb",
		"vm_area_struct", "vm_fault", "mm_struct", "task_struct", "pt_regs"} {
		var ours *btf.Struct
		if err := obj.TypeByName(name, &ours); err != nil {
			t.Errorf("%s: not in the object: %v", name, err)
			continue
		}
		var theirs *btf.Struct
		if err := kernel.TypeByName(name, &theirs); err != nil {
			t.Errorf("%s: not in the kernel: %v", name, err)
			continue
		}
		for _, m := range ours.Members {
			if !hasMember(theirs, m.Name) {
				t.Errorf("kernel struct %s has no field %s", name, m.Name)
			}
		}
	}
}

// hasMember looks through anonymous members, as CO-RE does.
func hasMember(t btf.Type, name string) bool {
	var members []btf.Member
	switch c := btf.UnderlyingType(t).(type) {
	case *btf.Struct:
		members = c.Members
	case *btf.Union:
		members = c.Members
	}
	for _, m := range members {
		if m.Name == name || (m.Name == "" && hasMember(m.Type, name)) {
			return true
		}
	}
	return false
}
