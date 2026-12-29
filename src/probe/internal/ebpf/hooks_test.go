package ebpf

import (
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"syscall"
	"testing"
)

type closer struct{ closed *int }

func (c closer) Close() error { *c.closed++; return nil }

// kernelWith attaches to exactly these symbols, like link.Kprobe on a kernel that has them.
func kernelWith(closed *int, symbols ...string) attachFunc {
	return func(_ hookSpec, symbol string) (io.Closer, error) {
		if slices.Contains(symbols, symbol) {
			return closer{closed}, nil
		}
		return nil, os.ErrNotExist
	}
}

var everyCoreSymbol = []string{
	"zpl_iter_read", "zpl_iter_write", "zpl_create", "zpl_mkdir", "zpl_unlink", "zpl_rmdir",
	"zpl_setattr", "zpl_link", "zpl_symlink", "zio_read", "spa_sync", "sched_process_exec",
	"zpl_xattr_user_set", "zpl_fallocate", "zpl_remap_file_range",
	"zpl_copy_file_range", "zpl_set_acl", "zpl_xattr_nfs41acl_set", "zpl_xattr_trusted_set",
}

func symbolFor(results []HookResult, h Hook) string {
	for _, r := range results {
		if r.Hook == h {
			return r.Symbol
		}
	}
	return "<not tried>"
}

func TestRenameSymbolPerRelease(t *testing.T) {
	var closed int
	cases := []struct {
		release string
		has     []string
		want    string
		missing []Hook
	}{
		{"25.04 (ZFS 2.3.0)", []string{"zpl_rename2"}, "zpl_rename2", []Hook{HookMmapWrite}},
		{"25.10 (ZFS 2.3.9)", []string{"zpl_rename"}, "zpl_rename", []Hook{HookMmapWrite}},
		{"27 (ZFS 2.4.4)", []string{"zpl_rename", "zpl_page_mkwrite"}, "zpl_rename", nil},
		{"both renames: the inner one counts each rename once", []string{"zpl_rename2", "zpl_rename"}, "zpl_rename2", []Hook{HookMmapWrite}},
	}
	for _, tc := range cases {
		links, results, err := attachHooks(coreHooks, nil, kernelWith(&closed, append(tc.has, everyCoreSymbol...)...))
		if err != nil {
			t.Fatalf("%s: %v", tc.release, err)
		}
		if got := symbolFor(results, HookRename); got != tc.want {
			t.Errorf("%s: rename attached to %q, want %q", tc.release, got, tc.want)
		}
		if len(links) != len(coreHooks)-len(tc.missing) {
			t.Errorf("%s: %d links", tc.release, len(links))
		}
		r := verdict(nil, results, nil, nil)
		if !slices.Equal(r.Missing, tc.missing) {
			t.Errorf("%s: missing %v, want %v", tc.release, r.Missing, tc.missing)
		}
		wantVerdict := VerdictOK
		if len(tc.missing) > 0 {
			wantVerdict = VerdictPartial
		}
		if r.Verdict != wantVerdict || (wantVerdict == VerdictPartial && !strings.Contains(r.Reason, "mmap_write")) {
			t.Errorf("%s: verdict %s %q", tc.release, r.Verdict, r.Reason)
		}
	}
}

func TestMissingOutOfBandWriteHooksArePartialAndKeepWriters(t *testing.T) {
	var closed int
	outOfBand := []string{"zpl_xattr_user_set", "zpl_fallocate", "zpl_remap_file_range",
		"zpl_copy_file_range", "zpl_set_acl", "zpl_xattr_nfs41acl_set", "zpl_xattr_trusted_set"}
	has := slices.DeleteFunc(slices.Clone(everyCoreSymbol), func(s string) bool { return slices.Contains(outOfBand, s) })
	kernel := kernelWith(&closed, append(has, "zpl_rename", "zpl_page_mkwrite", "dmu_tx_commit")...)
	_, results, err := attachHooks(coreHooks, nil, kernel)
	if err != nil {
		t.Fatal(err)
	}
	r := verdict(nil, results, nil, nil)
	want := []Hook{HookXattr, HookFallocate, HookClone, HookCopyRange, HookPosixACL, HookNFS4ACL, HookTrustedXattr}
	if r.Verdict != VerdictPartial || !slices.Equal(r.Missing, want) {
		t.Errorf("verdict %s, missing %v, want partial %v", r.Verdict, r.Missing, want)
	}
	var tried []string
	attach := func(spec hookSpec, symbol string) (io.Closer, error) {
		tried = append(tried, symbol)
		return kernel(spec, symbol)
	}
	if _, err := attachPart(partTxg, symbols(results), attach); err != nil {
		t.Fatalf("writers went down with an optional entry hook: %v", err)
	}
	for _, s := range outOfBand {
		if slices.Contains(tried, s) {
			t.Errorf("tried a return probe on %s, whose entry is not attached", s)
		}
	}
	r.Hooks, r.WriterState = results, WriterOn
	states := r.HookStates()
	for _, h := range []Hook{HookXattrReturn, HookFallocateReturn, HookCloneReturn,
		HookCopyRangeReturn, HookPosixACLReturn, HookNFS4ACLReturn, HookTrustedXattrReturn} {
		if states[h] != HookMissing {
			t.Errorf("%s is %s with its entry missing, want missing", h, states[h])
		}
	}
	if states[HookSymlinkReturn] != HookAttached {
		t.Errorf("symlink_return %s", states[HookSymlinkReturn])
	}
}

func TestAnAttachedOutOfBandEntryNeedsItsReturn(t *testing.T) {
	var closed int
	attached := symbols([]HookResult{{Hook: HookXattr, Symbol: "zpl_xattr_user_set"}})
	for h, sym := range map[Hook]string{HookCreate: "zpl_create", HookMkdir: "zpl_mkdir", HookUnlink: "zpl_unlink",
		HookRmdir: "zpl_rmdir", HookRename: "zpl_rename", HookSetattr: "zpl_setattr", HookLink: "zpl_link", HookSymlink: "zpl_symlink"} {
		attached[h] = sym
	}
	kernel := func(spec hookSpec, symbol string) (io.Closer, error) {
		if spec.hook == HookXattrReturn {
			return nil, os.ErrNotExist
		}
		return closer{&closed}, nil
	}
	if _, err := attachPart(partTxg, attached, kernel); err == nil || !strings.Contains(err.Error(), "zpl_xattr_user_set") {
		t.Errorf("an attached xattr entry without its return left writers on: %v", err)
	}
}

func TestAMissingRequiredHookStopsAttachingAndFails(t *testing.T) {
	var closed int
	has := slices.DeleteFunc(slices.Clone(everyCoreSymbol), func(s string) bool { return s == "zio_read" })
	links, results, err := attachHooks(coreHooks, nil, kernelWith(&closed, append(has, "zpl_rename")...))
	if err == nil || !errors.Is(err, os.ErrNotExist) || !strings.Contains(err.Error(), "zio_read") {
		t.Fatalf("err = %v", err)
	}
	if got := results[len(results)-1].Hook; got != HookZioRead {
		t.Errorf("kept attaching after the failure (last result %s)", got)
	}
	if len(links) != len(results)-2 { // zio_read failed, page_mkwrite is optional and absent
		t.Errorf("%d links for %d results", len(links), len(results))
	}
	r := verdict(nil, results, err, nil)
	if r.Verdict != VerdictFailed || !strings.HasPrefix(r.Reason, "attach: ") {
		t.Errorf("verdict %s %q", r.Verdict, r.Reason)
	}
}

func TestVerdictTakesTheFirstFailingStep(t *testing.T) {
	load, attach, self := errors.New("verifier"), errors.New("kprobe"), errors.New("comm")
	if r := verdict(load, nil, attach, self); r.Reason != "load: verifier" {
		t.Error(r.Reason)
	}
	if r := verdict(nil, nil, nil, self); r.Verdict != VerdictFailed || r.Reason != "self-test: comm" {
		t.Error(r.Reason)
	}
}

func TestMemlockEPERMNamesDeniedBPF(t *testing.T) {
	denied := memlockError(fmt.Errorf("failed to set memlock rlimit: %w", syscall.EPERM))
	r := verdict(denied, nil, nil, nil)
	if r.Reason != "load: bpf() not permitted: check the container's seccomp profile and capabilities" || !errors.Is(denied, syscall.EPERM) {
		t.Errorf("EPERM: %q", r.Reason)
	}
	other := memlockError(errors.New("getting original memlock rlimit: x"))
	if got := verdict(other, nil, nil, nil).Reason; got != "load: memlock: getting original memlock rlimit: x" {
		t.Errorf("other error: %q", got)
	}
}

func TestAPartIsAllOrNothingAndUnitsShareTheReturnProbes(t *testing.T) {
	var closed int
	attached := map[Hook]string{HookRead: "zpl_iter_read", HookWrite: "zpl_iter_write", HookCreate: "zpl_create"}
	links, err := attachPart(partReturns, attached, kernelWith(&closed, "zpl_iter_read"))
	if err == nil || links != nil || closed != 1 || !strings.Contains(err.Error(), "zpl_iter_write") {
		t.Errorf("half-attached returns: links=%d closed=%d err=%v", len(links), closed, err)
	}
	down := map[part]error{partTxg: errors.New("txg: no dmu_tx_commit")}
	if s := unitStatus(UnitBytes, down); !s.On {
		t.Errorf("bytes needs only the returns: %+v", s)
	}
	if s := unitStatus(UnitTxgWriters, down); s.On || !strings.Contains(s.Reason, "dmu_tx_commit") {
		t.Errorf("txg_writers without its part: %+v", s)
	}
	if got := partsOnlyFor(UnitTxgWriters, []Unit{UnitBytes, UnitTxgWriters}); !slices.Equal(got, []part{partTxg}) {
		t.Errorf("stopping txg_writers while bytes runs closes %v, want only the txg part", got)
	}
	if got := partsOnlyFor(UnitTxgWriters, []Unit{UnitTxgWriters}); !slices.Equal(got, []part{partReturns, partTxg}) {
		t.Errorf("stopping the only unit closes %v", got)
	}
}

func TestReturnProbesFollowTheirEntrysSymbol(t *testing.T) {
	var closed int
	var tried []string
	attach := func(_ hookSpec, symbol string) (io.Closer, error) {
		tried = append(tried, symbol)
		return closer{&closed}, nil
	}
	attached := map[Hook]string{HookRead: "zpl_iter_read", HookWrite: "zpl_iter_write", HookRename: "zpl_rename2"}
	for h, sym := range map[Hook]string{HookCreate: "zpl_create", HookMkdir: "zpl_mkdir", HookUnlink: "zpl_unlink",
		HookRmdir: "zpl_rmdir", HookSetattr: "zpl_setattr", HookLink: "zpl_link", HookSymlink: "zpl_symlink"} {
		attached[h] = sym
	}
	if _, err := attachPart(partTxg, attached, attach); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(tried, "zpl_rename2") || slices.Contains(tried, "zpl_rename") {
		t.Errorf("rename's return tried %v, want only the entry's zpl_rename2", tried)
	}
	if _, err := attachPart(partReturns, map[Hook]string{HookRead: "zpl_iter_read"}, attach); err == nil || !strings.Contains(err.Error(), "entry hook write") {
		t.Errorf("a return whose entry is not attached: %v", err)
	}
}

func TestLoadPlanLoadsNothingForAUnitThatIsOff(t *testing.T) {
	programs := func(units ...Unit) (out []string) {
		for _, g := range loadPlan(units) {
			out = append(out, g.programs...)
		}
		return out
	}
	none := programs()
	for _, p := range []string{"zpl_iter_read_return", "dmu_tx_commit", "zpl_mkdir_return"} {
		if slices.Contains(none, p) {
			t.Errorf("units off, yet %s is loaded", p)
		}
	}
	if b := programs(UnitBytes); !slices.Contains(b, "zpl_iter_read_return") || slices.Contains(b, "dmu_tx_commit") {
		t.Errorf("bytes only: %v", b)
	}
	both := programs(UnitBytes, UnitTxgWriters)
	if n := len(both); n != len(slices.Compact(slices.Sorted(slices.Values(both)))) {
		t.Errorf("a program is loaded twice: %v", both)
	}
}

func TestAnOptionalLoadFailureLeavesTheRestLoaded(t *testing.T) {
	var loaded []string
	load := func(fail string) func([]string) error {
		return func(programs []string) error {
			if slices.Contains(programs, fail) {
				return errors.New("verifier: invalid mem access")
			}
			loaded = append(loaded, programs...)
			return nil
		}
	}
	failed, err := loadAll(loadPlan([]Unit{UnitBytes, UnitTxgWriters}), load("dmu_tx_commit"))
	if err != nil || failed[string(partTxg)] == nil || len(failed) != 1 {
		t.Fatalf("failed %v err %v", failed, err)
	}
	if !slices.Contains(loaded, "zpl_iter_read_return") || !slices.Contains(loaded, "zpl_page_mkwrite") {
		t.Errorf("loaded %v, want the other groups", loaded)
	}
	if _, err := loadAll(loadPlan(nil), load("zio_read")); err == nil {
		t.Error("a required program that fails to load did not fail the load")
	}
	failed, _ = loadAll(loadPlan(nil), load("zpl_page_mkwrite"))
	if failed["zpl_page_mkwrite"] == nil {
		t.Errorf("optional core hook failure not reported: %v", failed)
	}
}

func TestEveryHookHasAProgramAndSymbols(t *testing.T) {
	seen := map[Hook]bool{}
	specs := slices.Clone(coreHooks)
	for _, p := range []part{partReturns, partTxg} {
		specs = append(specs, partHooks[p]...)
	}
	for _, s := range specs {
		if s.program == "" || (len(s.symbols) == 0) == (s.entry == 0) || seen[s.hook] {
			t.Errorf("spec %+v", s)
		}
		seen[s.hook] = true
	}
	for h := HookRead; h < hookCount; h++ {
		if !seen[h] {
			t.Errorf("hook %s has no spec", h)
		}
	}
}

func TestZPLHooksAreEveryEntryOnAZPLFunction(t *testing.T) {
	var want []Hook
	for _, s := range coreHooks {
		if strings.HasPrefix(s.program, "zpl_") {
			want = append(want, s.hook)
		}
	}
	if !slices.Equal(want, zplHooks) {
		t.Errorf("zplHooks %v, want %v: a ZPL hook missing there escapes DevCheck's busy count", zplHooks, want)
	}
}

func TestHookStatesFollowAttachmentAndUnits(t *testing.T) {
	r := Report{
		Hooks:       []HookResult{{Hook: HookRead, Symbol: "zpl_iter_read", Required: true}, {Hook: HookMmapWrite}},
		WriterState: WriterOff,
	}
	states := r.HookStates()
	if len(states) != int(hookCount)-1 {
		t.Fatalf("%d states, want every hook", len(states))
	}
	if states[HookRead] != HookAttached || states[HookMmapWrite] != HookMissing || states[HookTxCommit] != HookOff || states[HookReadReturn] != HookOff {
		t.Errorf("writers off: %v", states)
	}
	r.WriterState = WriterOn
	if states := r.HookStates(); states[HookTxCommit] != HookAttached || states[HookReadReturn] != HookAttached {
		t.Errorf("writers on: %v", states)
	}
	r.WriterState, r.Units = WriterOff, []UnitStatus{{Unit: UnitBytes, On: true}}
	if states := r.HookStates(); states[HookReadReturn] != HookAttached || states[HookTxCommit] != HookOff {
		t.Errorf("bytes on: %v", states)
	}
}

func TestEveryHookHasAProgramAndAStreamItsLossReaches(t *testing.T) {
	for h := Hook(1); h < hookCount; h++ {
		if programOf[h] == "" {
			t.Errorf("hook %s has no program", h)
		}
		if want := slices.Contains(zplHooks, h); slices.Contains(fedBy(h), StreamActivity) != want {
			t.Errorf("hook %s feeds %v", h, fedBy(h))
		}
	}
}
