package ebpf

import (
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"syscall"
)

type attachKind int

const (
	kprobe attachKind = iota
	kretprobe
	rawTracepoint
)

// hookSpec is one program and the kernel symbols it may attach to, tried in order.
type hookSpec struct {
	hook     Hook
	program  string // function name in bpf/spinwatch.bpf.c
	kind     attachKind
	symbols  []string
	required bool
	entry    Hook // a return probe attaches to the symbol this entry hook attached to
	// skipWithoutEntry: the entry is an optional core hook; its absence skips this return, not the part.
	skipWithoutEntry bool
}

func kprobeOn(h Hook, program string, symbols ...string) hookSpec {
	if len(symbols) == 0 {
		symbols = []string{program}
	}
	return hookSpec{hook: h, program: program, kind: kprobe, symbols: symbols, required: true}
}

func returnOf(h, entry Hook, program string) hookSpec {
	return hookSpec{hook: h, program: program, kind: kretprobe, required: true, entry: entry}
}

func optional(s hookSpec) hookSpec { s.required = false; return s }

func ifEntryAttached(s hookSpec) hookSpec { s.skipWithoutEntry = true; return s }

// coreHooks is the always-on hook set (README, "Hooks"). Where both rename symbols exist,
// zpl_rename calls zpl_rename2, so hooking the inner one sees every rename exactly once.
var coreHooks = []hookSpec{
	kprobeOn(HookRead, "zpl_iter_read"),
	kprobeOn(HookWrite, "zpl_iter_write"),
	kprobeOn(HookCreate, "zpl_create"),
	kprobeOn(HookMkdir, "zpl_mkdir"),
	kprobeOn(HookUnlink, "zpl_unlink"),
	kprobeOn(HookRmdir, "zpl_rmdir"),
	kprobeOn(HookRename, "zpl_rename", "zpl_rename2", "zpl_rename"),
	kprobeOn(HookSetattr, "zpl_setattr"),
	kprobeOn(HookLink, "zpl_link"),
	kprobeOn(HookSymlink, "zpl_symlink"),
	optional(kprobeOn(HookMmapWrite, "zpl_page_mkwrite")),
	optional(kprobeOn(HookXattr, "zpl_xattr_user_set")),
	optional(kprobeOn(HookFallocate, "zpl_fallocate")),
	optional(kprobeOn(HookClone, "zpl_remap_file_range")),
	optional(kprobeOn(HookCopyRange, "zpl_copy_file_range")),
	optional(kprobeOn(HookPosixACL, "zpl_set_acl")),
	optional(kprobeOn(HookNFS4ACL, "zpl_xattr_nfs41acl_set")),
	optional(kprobeOn(HookTrustedXattr, "zpl_xattr_trusted_set")),
	kprobeOn(HookZioRead, "zio_read"),
	kprobeOn(HookSpaSync, "spa_sync"),
	{hook: HookExec, program: "sched_process_exec", kind: rawTracepoint, symbols: []string{"sched_process_exec"}, required: true},
}

// zplHooks are the entry hooks on ZPL functions, the ones that write dev_sample. A new ZPL hook goes here too.
var zplHooks = []Hook{HookRead, HookWrite, HookCreate, HookMkdir, HookUnlink, HookRmdir, HookRename,
	HookSetattr, HookLink, HookSymlink, HookMmapWrite, HookXattr, HookFallocate, HookClone,
	HookCopyRange, HookPosixACL, HookNFS4ACL, HookTrustedXattr}

// part is a set of optional hooks loaded and attached together; a unit is on when all its parts are.
type part string

const (
	partReturns part = "returns" // read/write return probes: both units
	partTxg     part = "txg"     // dmu_tx_commit and the metadata return probes
)

var partHooks = map[part][]hookSpec{
	partReturns: {
		returnOf(HookReadReturn, HookRead, "zpl_iter_read_return"),
		returnOf(HookWriteReturn, HookWrite, "zpl_iter_write_return"),
	},
	partTxg: {
		kprobeOn(HookTxCommit, "dmu_tx_commit"),
		returnOf(HookCreateReturn, HookCreate, "zpl_create_return"),
		returnOf(HookMkdirReturn, HookMkdir, "zpl_mkdir_return"),
		returnOf(HookUnlinkReturn, HookUnlink, "zpl_unlink_return"),
		returnOf(HookRmdirReturn, HookRmdir, "zpl_rmdir_return"),
		returnOf(HookRenameReturn, HookRename, "zpl_rename_return"),
		returnOf(HookSetattrReturn, HookSetattr, "zpl_setattr_return"),
		returnOf(HookLinkReturn, HookLink, "zpl_link_return"),
		returnOf(HookSymlinkReturn, HookSymlink, "zpl_symlink_return"),
		ifEntryAttached(returnOf(HookXattrReturn, HookXattr, "zpl_xattr_user_set_return")),
		ifEntryAttached(returnOf(HookFallocateReturn, HookFallocate, "zpl_fallocate_return")),
		ifEntryAttached(returnOf(HookCloneReturn, HookClone, "zpl_remap_file_range_return")),
		ifEntryAttached(returnOf(HookCopyRangeReturn, HookCopyRange, "zpl_copy_file_range_return")),
		ifEntryAttached(returnOf(HookPosixACLReturn, HookPosixACL, "zpl_set_acl_return")),
		ifEntryAttached(returnOf(HookNFS4ACLReturn, HookNFS4ACL, "zpl_xattr_nfs41acl_set_return")),
		ifEntryAttached(returnOf(HookTrustedXattrReturn, HookTrustedXattr, "zpl_xattr_trusted_set_return")),
	},
}

var unitParts = map[Unit][]part{
	UnitBytes:      {partReturns},
	UnitTxgWriters: {partReturns, partTxg},
}

// programOf names each hook's program.
var programOf = func() map[Hook]string {
	programs := map[Hook]string{}
	for _, s := range slices.Concat(coreHooks, partHooks[partReturns], partHooks[partTxg]) {
		programs[s.hook] = s.program
	}
	return programs
}()

// partsFor lists the parts the switched-on units need, each once, in a fixed order.
func partsFor(units []Unit) []part {
	var parts []part
	for _, p := range []part{partReturns, partTxg} {
		for _, u := range units {
			if slices.Contains(unitParts[u], p) {
				parts = append(parts, p)
				break
			}
		}
	}
	return parts
}

// loadGroup is a set of programs loaded together; a group that fails takes down only its own hooks.
type loadGroup struct {
	name     string // the program of an optional core hook, or a part
	programs []string
	required bool
}

// loadPlan is what Open loads: the required core programs, then each optional core hook and
// each part the units need, each on its own. Nothing for a unit that is off is loaded.
func loadPlan(units []Unit) []loadGroup {
	core := loadGroup{name: "core", required: true}
	var optionals []loadGroup
	for _, s := range coreHooks {
		if s.required {
			core.programs = append(core.programs, s.program)
		} else {
			optionals = append(optionals, loadGroup{name: s.program, programs: []string{s.program}})
		}
	}
	plan := append([]loadGroup{core}, optionals...)
	for _, p := range partsFor(units) {
		g := loadGroup{name: string(p)}
		for _, s := range partHooks[p] {
			g.programs = append(g.programs, s.program)
		}
		plan = append(plan, g)
	}
	return plan
}

// loadAll loads the plan's groups in order. A required group's failure stops it; an optional
// group's failure is returned by name and the rest still load.
func loadAll(plan []loadGroup, load func(programs []string) error) (failed map[string]error, err error) {
	failed = map[string]error{}
	for _, g := range plan {
		if lerr := load(g.programs); lerr != nil {
			if g.required {
				return failed, lerr
			}
			failed[g.name] = lerr
		}
	}
	return failed, nil
}

// HookResult is how one hook fared at Open.
type HookResult struct {
	Hook     Hook
	Symbol   string // the symbol attached; empty when none was
	Required bool
	Err      error // the last load or attach error when none attached
}

// attachFunc attaches spec's program to one symbol.
type attachFunc func(spec hookSpec, symbol string) (io.Closer, error)

// attachHooks keeps the first of each spec's symbols that attaches (a return probe: its entry's).
// It stops at the first required hook that cannot attach and returns what it holds, for closing.
func attachHooks(specs []hookSpec, attached map[Hook]string, attach attachFunc) (links []io.Closer, results []HookResult, err error) {
	for _, spec := range specs {
		result := HookResult{Hook: spec.hook, Required: spec.required}
		symbols := spec.symbols
		if spec.entry != 0 {
			symbols = nil
			if sym := attached[spec.entry]; sym != "" {
				symbols = []string{sym}
			} else if spec.skipWithoutEntry {
				continue
			}
			result.Err = fmt.Errorf("entry hook %s is not attached", spec.entry)
		}
		for _, symbol := range symbols {
			l, aerr := attach(spec, symbol)
			if aerr == nil {
				links = append(links, l)
				result.Symbol, result.Err = symbol, nil
				break
			}
			result.Err = fmt.Errorf("%s: %w", symbol, aerr)
		}
		results = append(results, result)
		if result.Symbol == "" && spec.required {
			return links, results, fmt.Errorf("required hook %s: %w", spec.hook, result.Err)
		}
	}
	return links, results, nil
}

// symbols maps each attached hook to its symbol, for return probes to follow.
func symbols(results []HookResult) map[Hook]string {
	out := map[Hook]string{}
	for _, r := range results {
		if r.Symbol != "" {
			out[r.Hook] = r.Symbol
		}
	}
	return out
}

// attachPart attaches one part as a whole: on any failure it closes what it attached.
func attachPart(p part, attached map[Hook]string, attach attachFunc) ([]io.Closer, error) {
	links, _, err := attachHooks(partHooks[p], attached, attach)
	if err != nil {
		closeAll(links)
		return nil, fmt.Errorf("%s: %w", p, err)
	}
	return links, nil
}

func attachWriterParts(attached map[Hook]string, existing map[part][]io.Closer, attach attachFunc) (map[part][]io.Closer, error) {
	added := map[part][]io.Closer{}
	for _, p := range unitParts[UnitTxgWriters] {
		if len(existing[p]) != 0 {
			continue
		}
		links, err := attachPart(p, attached, attach)
		if err != nil {
			for _, links := range added {
				_ = closeAll(links)
			}
			return nil, err
		}
		added[p] = links
	}
	return added, nil
}

func closeAll(links []io.Closer) error {
	var errs []error
	for _, l := range links {
		errs = append(errs, l.Close())
	}
	return errors.Join(errs...)
}

// Verdict is the self-test outcome.
type Verdict string

const (
	VerdictOK      Verdict = "ok"      // every core hook attached, self-test passed
	VerdictPartial Verdict = "partial" // optional core hooks missing; see Report.Missing
	VerdictFailed  Verdict = "failed"  // nothing is attached; capture is unavailable
)

// UnitStatus says whether an optional unit is counting, and why not.
type UnitStatus struct {
	Unit   Unit
	On     bool
	Reason string
}

// ReturnProbeStatus describes one optional return hook's attachment at Open.
type ReturnProbeStatus struct {
	Hook      Hook
	Symbol    string
	Mechanism string
	MaxActive int // kernel slots per hook; zero when the default could not be determined
}

// Report is what Open found: per-hook results, the verdict and the optional units.
type Report struct {
	Verdict      Verdict
	Reason       string // why Failed, or which coverage Partial lacks
	Hooks        []HookResult
	Missing      []Hook // optional core hooks that did not attach
	Units        []UnitStatus
	ReturnProbes []ReturnProbeStatus
	WriterState  WriterState
	WriterReason string
}

// HookState is whether a hook is counting: attached, a core hook that failed to attach, or in a unit that is off.
type HookState string

const (
	HookAttached HookState = "attached"
	HookMissing  HookState = "missing"
	HookOff      HookState = "off"
)

// HookStates reports every hook. A unit's hooks are attached while it is on; writers count as on while verifying.
func (r Report) HookStates() map[Hook]HookState {
	states := map[Hook]HookState{}
	for h := Hook(1); h < hookCount; h++ {
		states[h] = HookOff
	}
	for _, result := range r.Hooks {
		states[result.Hook] = HookMissing
		if result.Symbol != "" {
			states[result.Hook] = HookAttached
		}
	}
	var on []Unit
	for _, u := range r.Units {
		if u.On {
			on = append(on, u.Unit)
		}
	}
	if r.WriterState == WriterOn {
		on = append(on, UnitTxgWriters)
	}
	for _, p := range partsFor(on) {
		for _, spec := range partHooks[p] {
			states[spec.hook] = HookAttached
			if spec.skipWithoutEntry && states[spec.entry] != HookAttached {
				states[spec.hook] = HookMissing
			}
		}
	}
	return states
}

// clone copies r so a Report handed out never changes under its holder.
func (r Report) clone() Report {
	r.Hooks = slices.Clone(r.Hooks)
	r.Missing = slices.Clone(r.Missing)
	r.Units = slices.Clone(r.Units)
	r.ReturnProbes = slices.Clone(r.ReturnProbes)
	return r
}

// unitStatus is on when every part the unit needs is up; otherwise the first part down says why.
func unitStatus(u Unit, down map[part]error) UnitStatus {
	for _, p := range unitParts[u] {
		if err := down[p]; err != nil {
			return UnitStatus{Unit: u, Reason: err.Error()}
		}
	}
	return UnitStatus{Unit: u, On: true}
}

// partsOnlyFor lists the parts of unit that none of the other running units needs.
func partsOnlyFor(unit Unit, running []Unit) []part {
	var out []part
	for _, p := range unitParts[unit] {
		shared := false
		for _, u := range running {
			shared = shared || (u != unit && slices.Contains(unitParts[u], p))
		}
		if !shared {
			out = append(out, p)
		}
	}
	return out
}

// verdict judges Open's steps in order; the first failure decides.
func verdict(loadErr error, hooks []HookResult, attachErr, selfTestErr error) Report {
	r := Report{Hooks: hooks}
	switch {
	case loadErr != nil:
		return failed(r, "load: "+loadErr.Error())
	case attachErr != nil:
		return failed(r, "attach: "+attachErr.Error())
	case selfTestErr != nil:
		return failed(r, "self-test: "+selfTestErr.Error())
	}
	for _, h := range hooks {
		if h.Symbol == "" && !h.Required {
			r.Missing = append(r.Missing, h.Hook)
		}
	}
	if len(r.Missing) == 0 {
		r.Verdict = VerdictOK
		return r
	}
	names := make([]string, len(r.Missing))
	for i, h := range r.Missing {
		names[i] = h.String()
	}
	r.Verdict = VerdictPartial
	r.Reason = "not counted on this kernel: " + strings.Join(names, ", ")
	return r
}

func failed(r Report, reason string) Report {
	r.Verdict, r.Reason = VerdictFailed, reason
	return r
}

// memlockError names the likely cause of an EPERM: RemoveMemlock's probe map was refused, so bpf(2) is.
func memlockError(err error) error {
	if errors.Is(err, syscall.EPERM) {
		return &bpfDeniedError{err}
	}
	return fmt.Errorf("memlock: %w", err)
}

type bpfDeniedError struct{ err error }

func (e *bpfDeniedError) Error() string {
	return "bpf() not permitted: check the container's seccomp profile and capabilities"
}

func (e *bpfDeniedError) Unwrap() error { return e.err }

// OpenError carries the Report of an Open that failed, so the caller can log and serve why.
type OpenError struct {
	Report Report
	Err    error
}

func (e *OpenError) Error() string { return "ebpf capture unavailable: " + e.Report.Reason }

func (e *OpenError) Unwrap() error { return e.Err }

// ErrClosed is returned by a call on a closed Capture.
var ErrClosed = errors.New("ebpf capture closed")

// ErrUnsupported is returned where the probe cannot run BPF at all (not linux/amd64).
var ErrUnsupported = errors.New("ebpf capture needs linux/amd64")
