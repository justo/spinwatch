//go:build linux && amd64

package ebpf

import (
	"bytes"
	"encoding/binary"
	"testing"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/asm"
)

// kernelVM interprets the committed object's programs, unprivileged, on one CPU. It does not stand
// in for the verifier, CO-RE (fields sit where bpf/kernel.h declares them) or concurrency.
type kernelVM struct {
	t        *testing.T
	programs map[string]*ebpf.ProgramSpec
	mem      [][]byte // a pointer is a block's index << 32 plus an offset into it; block 0 is NULL
	maps     map[string]*vmMap
	handles  map[uint64]*vmMap
	rodata   uint64
	now      uint64
	pidTgid  uint64
	task     uint64
	user     uint64 // the block bpf_probe_read_user may read
}

type vmMap struct {
	name            string
	key, value, max int
	handle          uint64
	inner           *vmMap // the live buffer of a stream; nil when the slot is empty
	elems           map[string]uint64
}

func newKernelVM(t *testing.T, countBytes bool) *kernelVM {
	t.Helper()
	spec, err := loadSpinwatch()
	must(t, err)
	rodata := bytes.Clone(spec.Maps[".rodata"].Contents[0].Value.([]byte))
	if countBytes {
		rodata[spec.Variables["count_bytes"].Offset] = 1
	}
	vm := &kernelVM{t: t, programs: spec.Programs, mem: [][]byte{nil}, maps: map[string]*vmMap{}, handles: map[uint64]*vmMap{}, now: 1000}
	vm.rodata = vm.alloc(rodata)
	for name, m := range spec.Maps {
		vm.maps[name] = vm.newMap(m)
		if m.InnerMap != nil {
			vm.maps[name].inner = vm.newMap(m.InnerMap)
		}
		if m.Type == ebpf.Array || m.Type == ebpf.PerCPUArray {
			for i := range m.MaxEntries {
				vm.maps[name].elems[string(le(i))] = vm.alloc(make([]byte, m.ValueSize))
			}
		}
	}
	vm.runAs(500, 501, "worker")
	return vm
}

func (vm *kernelVM) newMap(m *ebpf.MapSpec) *vmMap {
	out := &vmMap{name: m.Name, key: int(m.KeySize), value: int(m.ValueSize), max: int(m.MaxEntries), elems: map[string]uint64{}}
	out.handle = vm.alloc(nil)
	vm.handles[out.handle] = out
	return out
}

func le(v any) []byte {
	var b bytes.Buffer
	if err := binary.Write(&b, binary.LittleEndian, v); err != nil {
		panic(err)
	}
	return b.Bytes()
}

func (vm *kernelVM) alloc(b []byte) uint64 {
	vm.mem = append(vm.mem, b)
	return uint64(len(vm.mem)-1) << 32
}

// at is n bytes at p, or nil when they are not all inside one block.
func (vm *kernelVM) at(p uint64, n int) []byte {
	block, off := p>>32, int(uint32(p))
	if block == 0 || block >= uint64(len(vm.mem)) || off+n > len(vm.mem[block]) {
		return nil
	}
	return vm.mem[block][off : off+n]
}

func (vm *kernelVM) put(name string, key, value any) {
	vm.maps[name].elems[string(le(key))] = vm.alloc(le(value))
}

func (vm *kernelVM) setGate(generation uint32) { vm.put("writer_control", uint32(0), generation) }

// runAs makes the current thread tid of process tgid. Its group leader started at tgid * 10.
func (vm *kernelVM) runAs(tgid, tid uint32, comm string) {
	type taskStruct struct {
		Flags, _           uint32
		MM, Leader, Booted uint64
		Comm               [16]byte
	}
	leader := taskStruct{Booted: uint64(tgid) * 10}
	copy(leader.Comm[:], comm)
	args := vm.user
	if args == 0 {
		args = vm.alloc(nil)
	}
	mm := vm.alloc(le([2]uint64{args, args + uint64(len(vm.mem[args>>32]))}))
	thread := taskStruct{MM: mm, Leader: vm.alloc(le(leader)), Booted: 1, Comm: [16]byte{'t'}}
	vm.task, vm.pidTgid = vm.alloc(le(thread)), uint64(tgid)<<32|uint64(tid)
}

// enter runs a kprobe program with the function's arguments, leave a kretprobe with its result.
func (vm *kernelVM) enter(program string, args ...uint64) {
	vm.t.Helper()
	regs := make([]uint64, 9)
	copy(regs, args)
	vm.run(program, vm.alloc(le(regs)))
}

func (vm *kernelVM) leave(program string, result int64) {
	vm.t.Helper()
	regs := make([]uint64, 9)
	regs[5] = uint64(result) // ax
	vm.run(program, vm.alloc(le(regs)))
}

func (vm *kernelVM) run(program string, ctx uint64) {
	vm.t.Helper()
	const stackSize = 512
	insns := vm.programs[program].Instructions
	index, slots := map[int]int{}, make([]int, len(insns)) // jumps count 8-byte slots; a 64-bit load takes two
	for it := insns.Iterate(); it.Next(); {
		index[int(it.Offset)], slots[it.Index] = it.Index, int(it.Offset)
	}
	var r [11]uint64
	r[asm.R1], r[asm.RFP] = ctx, vm.alloc(make([]byte, stackSize))+stackSize
	for pc, steps := 0, 0; ; pc, steps = pc+1, steps+1 {
		if steps > 100_000 {
			vm.t.Fatalf("%s does not terminate", program)
		}
		ins := insns[pc]
		op := ins.OpCode
		bad := func(why string) { vm.t.Helper(); vm.t.Fatalf("%s[%d] %v: %s", program, pc, ins, why) }
		access := func(p uint64) []byte {
			b := vm.at(p, op.Size().Sizeof())
			if b == nil {
				bad("access outside its block")
			}
			return b
		}
		operand := uint64(ins.Constant)
		if (op.Class().IsALU() || op.Class().IsJump()) && op.Source() == asm.RegSource {
			operand = r[ins.Src]
		}
		switch class := op.Class(); {
		case op.IsDWordLoad():
			switch ins.Src {
			case asm.PseudoMapFD:
				r[ins.Dst] = vm.maps[ins.Reference()].handle
			case asm.PseudoMapValue:
				if ins.Reference() != ".rodata" {
					bad("unexpected data section")
				}
				r[ins.Dst] = vm.rodata + uint64(ins.Constant)>>32
			default:
				r[ins.Dst] = uint64(ins.Constant)
			}
		case class == asm.LdXClass:
			var wide [8]byte
			copy(wide[:], access(r[ins.Src]+uint64(int64(ins.Offset))))
			r[ins.Dst] = binary.LittleEndian.Uint64(wide[:])
		case class == asm.StXClass && op.Mode() == asm.MemMode:
			copy(access(r[ins.Dst]+uint64(int64(ins.Offset))), le(r[ins.Src]))
		case class.IsALU():
			v, ok := alu(op, r[ins.Dst], operand)
			if !ok {
				bad("unsupported ALU operation")
			}
			r[ins.Dst] = v
		case op.JumpOp() == asm.Exit:
			return
		case op.JumpOp() == asm.Call:
			r[asm.R0] = vm.helper(asm.BuiltinFunc(ins.Constant), r[1:6], bad)
			r[1], r[2], r[3], r[4], r[5] = 0, 0, 0, 0, 0
		case class.IsJump():
			taken, ok := jumps(op, r[ins.Dst], operand)
			if !ok {
				bad("unsupported jump")
			}
			if taken {
				next, ok := index[slots[pc]+1+int(ins.Offset)]
				if !ok {
					bad("jump into the middle of an instruction")
				}
				pc = next - 1
			}
		default:
			bad("unsupported instruction")
		}
	}
}

func alu(op asm.OpCode, a, b uint64) (uint64, bool) {
	shift := uint64(63)
	if op.Class() == asm.ALUClass {
		a, b, shift = uint64(uint32(a)), uint64(uint32(b)), 31
	}
	switch op.ALUOp() {
	case asm.Mov:
		a = b
	case asm.Add:
		a += b
	case asm.Sub:
		a -= b
	case asm.And:
		a &= b
	case asm.Or:
		a |= b
	case asm.Xor:
		a ^= b
	case asm.LSh:
		a <<= b & shift
	case asm.RSh:
		a >>= b & shift
	default:
		return 0, false
	}
	if op.Class() == asm.ALUClass {
		a = uint64(uint32(a))
	}
	return a, true
}

func jumps(op asm.OpCode, a, b uint64) (taken, ok bool) {
	sa, sb := int64(a), int64(b)
	if op.Class() == asm.Jump32Class {
		a, b, sa, sb = uint64(uint32(a)), uint64(uint32(b)), int64(int32(a)), int64(int32(b))
	}
	switch op.JumpOp() {
	case asm.Ja:
		return true, true
	case asm.JEq:
		return a == b, true
	case asm.JNE:
		return a != b, true
	case asm.JGT:
		return a > b, true
	case asm.JLT:
		return a < b, true
	case asm.JSGT:
		return sa > sb, true
	case asm.JSLT:
		return sa < sb, true
	}
	return false, false
}

func (vm *kernelVM) helper(fn asm.BuiltinFunc, a []uint64, bad func(string)) uint64 {
	errno := func(n int64) uint64 { return uint64(-n) }
	arg := func(p uint64, n int) []byte {
		b := vm.at(p, n)
		if b == nil {
			bad("helper argument outside its block")
		}
		return b
	}
	switch fn {
	case asm.FnKtimeGetNs:
		vm.now++
		return vm.now
	case asm.FnGetCurrentPidTgid:
		return vm.pidTgid
	case asm.FnGetCurrentCgroupId:
		return 72
	case asm.FnGetCurrentTask, asm.FnGetCurrentTaskBtf:
		return vm.task
	case asm.FnProbeReadKernel, asm.FnProbeReadUser:
		dst, src := arg(a[0], int(a[1])), vm.at(a[2], int(a[1]))
		if fn == asm.FnProbeReadUser && a[2]>>32 != vm.user>>32 {
			src = nil
		}
		if src == nil {
			clear(dst)
			return errno(14)
		}
		copy(dst, src)
		return 0
	case asm.FnProbeReadKernelStr:
		dst := arg(a[0], int(a[1]))
		for i := range dst {
			c := vm.at(a[2]+uint64(i), 1)
			if c == nil {
				return errno(14)
			}
			dst[i] = c[0]
			if i == len(dst)-1 {
				dst[i] = 0
			}
			if dst[i] == 0 {
				return uint64(i + 1)
			}
		}
		return 0
	}

	m := vm.handles[a[0]]
	if m == nil {
		bad("not a map")
	}
	key := string(arg(a[1], m.key))
	switch fn {
	case asm.FnMapLookupElem:
		if vm.maps[m.name] == m && StreamCapacity[Stream(m.name)] != 0 {
			if m.inner == nil {
				return 0
			}
			return m.inner.handle
		}
		return m.elems[key]
	case asm.FnMapUpdateElem:
		_, exists := m.elems[key]
		switch {
		case exists && a[3] == 1: // BPF_NOEXIST
			return errno(17)
		case !exists && len(m.elems) >= m.max:
			return errno(7)
		}
		m.elems[key] = vm.alloc(bytes.Clone(arg(a[2], m.value)))
		return 0
	case asm.FnMapDeleteElem:
		if _, ok := m.elems[key]; !ok {
			return errno(2)
		}
		delete(m.elems, key)
		return 0
	}
	bad("unsupported helper")
	return 0
}

// vmRows decodes a stream's live buffer, or a plain map, through the Go twins.
func vmRows[K comparable, V any](vm *kernelVM, name string) map[K]V {
	vm.t.Helper()
	m := vm.maps[name]
	if m.inner != nil {
		m = m.inner
	}
	out := map[K]V{}
	for key, p := range m.elems {
		var k K
		var v V
		must(vm.t, binary.Read(bytes.NewReader([]byte(key)), binary.LittleEndian, &k))
		must(vm.t, binary.Read(bytes.NewReader(vm.at(p, m.value)), binary.LittleEndian, &v))
		out[k] = v
	}
	return out
}

// counters is the nonzero slots of hook_calls or drops.
func counters[E ~uint32](vm *kernelVM, name string) map[E]uint64 {
	out := map[E]uint64{}
	for i, n := range vmRows[uint32, uint64](vm, name) {
		if n != 0 {
			out[E(i)] = n
		}
	}
	return out
}
