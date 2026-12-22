//go:build linux && amd64

package ebpf

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

type testLog struct{ t *testing.T }

func (w testLog) Write(p []byte) (int, error) {
	w.t.Log(strings.TrimRight(string(p), "\n"))
	return len(p), nil
}

// canLoadBPF reports whether this process holds CAP_BPF and CAP_PERFMON, or CAP_SYS_ADMIN.
func canLoadBPF(t *testing.T) bool {
	status, err := os.ReadFile("/proc/self/status")
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(string(status), "\n") {
		if hex, ok := strings.CutPrefix(line, "CapEff:"); ok {
			caps, err := strconv.ParseUint(strings.TrimSpace(hex), 16, 64)
			if err != nil {
				t.Fatal(err)
			}
			has := func(c uint) bool { return caps&(1<<c) != 0 }
			return has(unix.CAP_SYS_ADMIN) || (has(unix.CAP_BPF) && has(unix.CAP_PERFMON))
		}
	}
	return false
}

// openOrSkip skips only without the capabilities and SPINWATCH_EBPF_REQUIRE; otherwise any failure
// to open fails, a verifier rejection included (its log is printed at Debug).
func openOrSkip(t *testing.T, cfg Config) *Capture {
	t.Helper()
	if !canLoadBPF(t) {
		if os.Getenv("SPINWATCH_EBPF_REQUIRE") != "" {
			t.Fatal("SPINWATCH_EBPF_REQUIRE is set but this process lacks CAP_BPF + CAP_PERFMON or CAP_SYS_ADMIN")
		}
		t.Skip("needs CAP_BPF and CAP_PERFMON, or CAP_SYS_ADMIN")
	}
	cfg.Log = slog.New(slog.NewTextHandler(testLog{t}, &slog.HandlerOptions{Level: slog.LevelDebug}))
	c, err := Open(cfg)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { c.Close() })
	r := c.Report()
	for _, h := range r.Hooks {
		t.Logf("hook %-12s symbol %-16q err %v", h.Hook, h.Symbol, h.Err)
	}
	t.Logf("verdict %s %q units %+v", r.Verdict, r.Reason, r.Units)
	for _, ret := range r.ReturnProbes {
		t.Logf("return_probe hook=%s symbol=%s mechanism=%s maxactive=%d", ret.Hook, ret.Symbol, ret.Mechanism, ret.MaxActive)
	}
	return c
}

func TestOpenAttachesAndCountsExecs(t *testing.T) {
	c := openOrSkip(t, Config{Bytes: true, TxgWriters: true})
	report := c.Report()
	for _, u := range report.Units {
		if !u.On {
			t.Errorf("unit %s is off: %s", u.Unit, u.Reason)
		}
	}
	if want := returnHooks(report, partReturns, partTxg); len(report.ReturnProbes) != want {
		t.Errorf("attached %d of %d return hooks: %+v", len(report.ReturnProbes), want, report.ReturnProbes)
	}
	c.Drain()

	const n = 200
	started := map[uint32]bool{}
	for range n {
		p, err := os.StartProcess("/bin/true", []string{"/bin/true", "--spinwatch-test"}, &os.ProcAttr{})
		if err != nil {
			t.Fatal(err)
		}
		started[uint32(p.Pid)] = true
		if _, err := p.Wait(); err != nil {
			t.Fatal(err)
		}
	}
	snap := c.Drain()
	seen := 0
	for _, e := range snap.Execs {
		if !started[e.TGID] {
			continue
		}
		seen++
		if e.Comm != "true" || len(e.Argv) != 2 || e.Argv[1] != "--spinwatch-test" || e.Execs != 1 || e.StartBoot == 0 || e.ArgvTruncated {
			t.Errorf("exec row %+v", e)
		}
	}
	if seen != n || snap.Dropped[StreamExecs] != 0 || snap.Errors[StreamExecs] != nil {
		t.Errorf("saw %d of %d execs; dropped %d; err %v", seen, n, snap.Dropped[StreamExecs], snap.Errors[StreamExecs])
	}
}

func envInt(t *testing.T, name string, def int) int {
	v := os.Getenv(name)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return n
}

// TestZFS needs a ZFS dataset; env vars in README, "Testing".
func TestZFS(t *testing.T) {
	dir, name := os.Getenv("SPINWATCH_EBPF_DIR"), os.Getenv("SPINWATCH_EBPF_DATASET")
	if dir == "" || name == "" {
		t.Skip("set SPINWATCH_EBPF_DIR and SPINWATCH_EBPF_DATASET to run on a ZFS dataset")
	}
	c := openOrSkip(t, Config{Bytes: true, TxgWriters: true})
	ds := watch(t, c, dir, name)
	c.Drain()
	me := uint32(os.Getpid())

	var all []Snapshot
	calls := map[Hook]uint64{}
	synced, ours := map[uint64]bool{}, map[uint64]uint64{}
	var dev DevCheck
	var devResult CheckResult
	zfsDevs := map[Dev]bool{ds.Dev: true}
	drain := func() Snapshot {
		s := c.Drain()
		all = append(all, s)
		devResult = dev.Observe(s, zfsDevs)
		for h, n := range s.HookCalls {
			calls[h] += n
		}
		for _, x := range s.TxgSyncs {
			if x.Pool == ds.Pool() {
				synced[x.Txg] = true
			}
		}
		for _, w := range s.TxgWriters {
			if w.TGID == me && w.Dataset == ds {
				ours[w.Txg] += w.Commits
			}
		}
		return s
	}

	if cold := os.Getenv("SPINWATCH_EBPF_COLD_FILE"); cold != "" {
		record := envInt(t, "SPINWATCH_EBPF_RECORDSIZE", 128<<10)
		misses := func(s Snapshot) (ours, all uint64, firstOurs bool) {
			var first time.Time
			for _, r := range s.DiskReads {
				if r.Pool != ds.Pool() {
					continue
				}
				all += r.Events
				if r.TGID == me {
					ours += r.Events
				}
				if first.IsZero() || r.First.Before(first) {
					first, firstOurs = r.First, r.TGID == me
				}
			}
			return ours, all, firstOurs
		}
		size := readAll(t, cold)
		first := drain()
		warmSize := readAll(t, cold)
		second := drain()
		// On ZFS 2.3.0 most prefetch reads are issued from z_rd_int, so only the pool total and
		// the first miss are ours to check.
		want := uint64(size / int64(record))
		ours, all, firstOurs := misses(first)
		t.Logf("cold read %d bytes (%d records): %d disk reads on the pool, %d by us, first ours %v", size, want, all, ours, firstOurs)
		if all < want*9/10 || ours == 0 || !firstOurs {
			t.Errorf("cold read: %d disk reads (%d ours, first ours %v), want about %d with the first ours", all, ours, firstOurs, want)
		}
		if ours, all, _ := misses(second); ours != 0 {
			t.Errorf("warm read: %d disk reads by us (%d on the pool), want 0", ours, all)
		}
		checkBytes(t, append([]Snapshot{first}, second), me, ds, OpRead, uint64(size+warmSize))
	}

	work, err := os.MkdirTemp(dir, "spinwatch-ebpf-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(work) })
	f := filepath.Join(work, "a")
	block := bytes.Repeat([]byte("x"), 4096)
	fh, err := os.Create(f)
	if err != nil {
		t.Fatal(err)
	}
	const writes = 64
	for range writes {
		if _, err := fh.Write(block); err != nil {
			t.Fatal(err)
		}
	}
	must(t, fh.Close())
	bulkWrite := drain()
	checkBytes(t, []Snapshot{bulkWrite}, me, ds, OpWrite, writes*uint64(len(block)))

	// Each metadata hook alone in a drain: it must fire and land on this dataset, as ours.
	for _, op := range []struct {
		hook Hook
		do   func() error
	}{
		{HookSetattr, func() error { return os.Chmod(f, 0o600) }},
		{HookLink, func() error { return os.Link(f, f+".link") }},
		{HookSymlink, func() error { return os.Symlink("a", filepath.Join(work, "sym")) }},
		{HookRename, func() error { return os.Rename(f+".link", f+".moved") }},
		{HookUnlink, func() error { return os.Remove(f + ".moved") }},
		{HookMkdir, func() error { return os.Mkdir(filepath.Join(work, "d"), 0o755) }},
		{HookRmdir, func() error { return os.Remove(filepath.Join(work, "d")) }},
		{HookCreate, func() error { g, err := os.Create(filepath.Join(work, "b")); g.Close(); return err }},
	} {
		must(t, op.do())
		s := drain()
		var ours uint64
		for _, a := range s.Activity {
			if a.TGID == me && a.Dataset == ds && a.Op == OpWrite {
				ours += a.Events
			}
		}
		if s.HookCalls[op.hook] == 0 || ours == 0 {
			t.Errorf("%s: %d calls, %d write events by us on %s", op.hook, s.HookCalls[op.hook], ours, ds.Name)
		}
	}
	// TxgCheck holds all writers until the pool's first sync. Wait before
	// asserting on one drain at a time, including the failed-call control.
	for until := time.Now().Add(30 * time.Second); len(synced) == 0; {
		if time.Now().After(until) {
			t.Fatal("no initial TXG sync for the watched pool")
		}
		unix.Sync()
		time.Sleep(250 * time.Millisecond)
		drain()
	}
	outOfBandWrites(t, c, drain, work, f, me, ds)
	mmapWrite(t, f)
	fixtureContents := []byte("x")
	failedRmdir := rmdirPopulated(t, work, fixtureContents)
	unix.Sync()

	// Wait until every txg our writes went into has started syncing.
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		drain()
		if devResult != CheckPending && len(ours) > 0 && allSynced(ours, synced) {
			break
		}
		unix.Sync()
		time.Sleep(time.Second)
	}
	t.Logf("dev check %s: watched device %s, last sample %s", devResult, ds.Dev, all[len(all)-1].DevSample)
	if devResult != CheckConfirmed {
		t.Error("dev check did not observe a matching ZFS device")
	}
	for _, h := range []Hook{HookWrite, HookSpaSync, HookTxCommit, HookWriteReturn, HookMkdirReturn, HookRmdirReturn} {
		if calls[h] == 0 {
			t.Errorf("hook %s never fired", h)
		}
	}
	if symbolOf(c.Report(), HookMmapWrite) != "" && calls[HookMmapWrite] == 0 {
		t.Error("mmap write hook attached but never fired")
	}
	t.Logf("our txgs (txg: commits) %v; pool syncs seen %d", ours, len(synced))
	for _, s := range all {
		for _, w := range s.TxgWriters {
			if w.TGID == failedRmdir {
				t.Errorf("rmdir of a populated directory (ENOTEMPTY) was credited as a writer of txg %d", w.Txg)
			}
		}
	}
	if len(ours) == 0 || !allSynced(ours, synced) {
		t.Errorf("our writes went into txgs %v; not all of them were seen syncing", ours)
	}

	for _, s := range all {
		for stream, n := range s.Dropped {
			if n > 0 {
				t.Logf("dropped %d on %s", n, stream)
			}
		}
	}
	checkBytes(t, all, me, ds, OpWrite, writes*uint64(len(block))+uint64(len(fixtureContents)))
	if other := os.Getenv("SPINWATCH_EBPF_UNWATCHED_DIR"); other != "" {
		noCreditAfterAWatchedCall(t, c, work, other)
	}
}

// rmdirPopulated has a child process fail to remove a non-empty directory (ENOTEMPTY, which
// still commits a transaction) and returns the child's tgid.
func rmdirPopulated(t *testing.T, work string, contents []byte) uint32 {
	t.Helper()
	full := filepath.Join(work, "full")
	must(t, os.Mkdir(full, 0o755))
	must(t, os.WriteFile(filepath.Join(full, "x"), contents, 0o644))
	p, err := os.StartProcess("/bin/rmdir", []string{"rmdir", full}, &os.ProcAttr{})
	if err != nil {
		t.Fatal(err)
	}
	if st, err := p.Wait(); err != nil || st.Success() {
		t.Fatalf("rmdir of a populated directory: %v %v, want it to fail", st, err)
	}
	return uint32(p.Pid)
}

// noCreditAfterAWatchedCall: after a watched mkdir, the same thread's commits on an unwatched
// dataset (fallocate punch-hole) must not be credited to the watched one.
func noCreditAfterAWatchedCall(t *testing.T, c *Capture, work, unwatched string) {
	t.Helper()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	g, err := os.CreateTemp(unwatched, "spinwatch-ebpf-unwatched-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(g.Name())
	defer g.Close()
	must(t, g.Truncate(1<<20))
	must(t, os.Mkdir(filepath.Join(work, "watched"), 0o755))
	c.Drain()
	for i := range 20 {
		must(t, unix.Fallocate(int(g.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, int64(i)*4096, 4096))
	}
	unix.Sync()
	time.Sleep(time.Second)
	for _, w := range c.Drain().TxgWriters {
		if w.TGID == uint32(os.Getpid()) {
			t.Errorf("commits on an unwatched dataset were credited to %s, txg %d", w.Dataset.Name, w.Txg)
		}
	}
}

// stat packs dev_t differently from MKDEV, including the high bits of the minor.
func devFromStat(dev uint64) Dev { return Dev{unix.Major(dev), unix.Minor(dev)} }

func TestDeviceEncodingsAgreeWithMountInfo(t *testing.T) {
	for _, tc := range []struct {
		mountinfo string
		kernel    uint32
		stat      uint64
	}{
		{"0:57", 0x00000039, 0x00000039},
		{"0:300", 0x0000012c, 0x0010002c},
		{"8:300", 0x0080012c, 0x0010082c},
		{"4095:1048575", 0xffffffff, 0xffffffff},
	} {
		want, err := ParseDev(tc.mountinfo)
		if err != nil {
			t.Fatal(err)
		}
		if got := devFromStat(tc.stat); got != want {
			t.Errorf("stat %#x: got %v, want %v", tc.stat, got, want)
		}
		if got := devFromKernel(tc.kernel); got != want || want.kernel() != tc.kernel {
			t.Errorf("kernel %#x: decoded %v and encoded %#x, want %v and %#x",
				tc.kernel, got, want.kernel(), want, tc.kernel)
		}
	}
}

func watch(t *testing.T, c *Capture, dir, name string) Dataset {
	t.Helper()
	var st unix.Stat_t
	if err := unix.Stat(dir, &st); err != nil {
		t.Fatal(err)
	}
	ds := Dataset{Dev: devFromStat(st.Dev), Name: name}
	if err := c.SetWatchedDatasets([]Dataset{ds}); err != nil {
		t.Fatal(err)
	}
	if err := c.SetWatchedPools([]string{ds.Pool()}); err != nil {
		t.Fatal(err)
	}
	return ds
}

// TestWatch logs every row for SPINWATCH_EBPF_WATCH_SECONDS while a rig workload runs (README, "Testing").
func TestWatch(t *testing.T) {
	seconds := envInt(t, "SPINWATCH_EBPF_WATCH_SECONDS", 0)
	dir, name := os.Getenv("SPINWATCH_EBPF_DIR"), os.Getenv("SPINWATCH_EBPF_DATASET")
	if seconds == 0 || dir == "" || name == "" {
		t.Skip("set SPINWATCH_EBPF_WATCH_SECONDS, SPINWATCH_EBPF_DIR and SPINWATCH_EBPF_DATASET")
	}
	units := os.Getenv("SPINWATCH_EBPF_UNITS")
	if units == "" {
		units = "bytes,txg_writers"
	}
	cfg := Config{Bytes: strings.Contains(units, "bytes"), TxgWriters: strings.Contains(units, "txg_writers")}
	c := openOrSkip(t, cfg)
	watch(t, c, dir, name)
	c.Drain()
	firstDrops := append([]uint64(nil), c.prevDrops...)

	ms := func(at time.Time) int64 { return at.UnixMilli() }
	for end := time.Now().Add(time.Duration(seconds) * time.Second); time.Now().Before(end); {
		time.Sleep(time.Second)
		s := c.Drain()
		for _, r := range s.Activity {
			t.Logf("activity comm=%q tgid=%d op=%s events=%d first=%d last=%d", r.Comm, r.TGID, r.Op, r.Events, ms(r.First), ms(r.Last))
		}
		for _, r := range s.DiskReads {
			t.Logf("disk_read comm=%q tgid=%d events=%d first=%d last=%d", r.Comm, r.TGID, r.Events, ms(r.First), ms(r.Last))
		}
		for _, r := range s.TxgSyncs {
			t.Logf("txg_sync txg=%d at=%d", r.Txg, ms(r.At))
		}
		for _, r := range s.Transfers {
			t.Logf("bytes comm=%q tgid=%d op=%s calls=%d bytes=%d", r.Comm, r.TGID, r.Op, r.Calls, r.Bytes)
		}
		for stream, n := range s.Dropped {
			if n > 0 {
				t.Logf("dropped stream=%s n=%d", stream, n)
			}
		}
		for stream, err := range s.Errors {
			t.Logf("error stream=%s err=%v", stream, err)
		}
		for _, r := range s.TxgWriters {
			t.Logf("txg_writer comm=%q tgid=%d txg=%d commits=%d verified=%v first=%d last=%d", r.Comm, r.TGID, r.Txg, r.Commits, r.Verified, ms(r.First), ms(r.Last))
		}
	}
	for reason, n := range deltas[Drop](firstDrops, c.prevDrops) {
		if n > 0 {
			t.Logf("kernel_drop reason=%s n=%d", reason, n)
		}
	}
	t.Logf("units %+v", c.Report().Units)
}

func allSynced(txgs map[uint64]uint64, synced map[uint64]bool) bool {
	for txg := range txgs {
		if !synced[txg] {
			return false
		}
	}
	return true
}

func readAll(t *testing.T, path string) int64 {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	buf := make([]byte, 1<<20)
	var n int64
	for {
		m, err := f.Read(buf)
		n += int64(m)
		if err != nil {
			return n
		}
	}
}

func checkBytes(t *testing.T, snaps []Snapshot, me uint32, ds Dataset, op Op, want uint64) {
	t.Helper()
	var got uint64
	for _, s := range snaps {
		for _, x := range s.Transfers {
			if x.TGID == me && x.Dataset == ds && x.Op == op {
				got += x.Bytes
			}
		}
	}
	if got != want {
		t.Errorf("%s bytes: counted %d, did %d", op, got, want)
	}
}

func mmapWrite(t *testing.T, path string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	m, err := unix.Mmap(int(f.Fd()), 0, 4096, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_SHARED)
	if err != nil {
		t.Fatal(err)
	}
	m[0] = 'y'
	must(t, unix.Msync(m, unix.MS_SYNC))
	must(t, unix.Munmap(m))
}

// outOfBandWrites checks the writes that reach no write_iter or inode op, each alone in a drain on
// an existing file: activity and, on success only, a writer row. An unattached hook is skipped.
func outOfBandWrites(t *testing.T, c *Capture, drain func() Snapshot, work, src string, me uint32, ds Dataset) {
	t.Helper()
	falloc, clone, copied := filepath.Join(work, "falloc"), filepath.Join(work, "clone"), filepath.Join(work, "copied")
	for _, p := range []string{falloc, clone, copied} {
		must(t, os.WriteFile(p, nil, 0o600))
	}
	unix.Sync()
	drain()
	onFile := func(path string, do func(fd int) error) func() error {
		return func() error {
			fh, err := os.OpenFile(path, os.O_RDWR, 0)
			if err != nil {
				return err
			}
			defer fh.Close()
			return do(int(fh.Fd()))
		}
	}
	// Only some pools clone, and a dataset has one ACL type or neither.
	mayRefuse := []Hook{HookClone, HookPosixACL, HookNFS4ACL}
	const posixACL, nfs4ACL = "system.posix_acl_access", "system.nfs4_acl_xdr"
	for _, op := range []struct {
		hook   Hook
		name   string
		do     func() error
		failed bool
	}{
		{HookXattr, "set", func() error { return unix.Setxattr(src, "user.spinwatch", []byte("1"), 0) }, false},
		{HookXattr, "create existing (EEXIST)", func() error {
			return unix.Setxattr(src, "user.spinwatch", []byte("2"), unix.XATTR_CREATE)
		}, true},
		{HookXattr, "remove", func() error { return unix.Removexattr(src, "user.spinwatch") }, false},
		{HookFallocate, "extend an empty file", onFile(falloc, func(fd int) error { return unix.Fallocate(fd, 0, 0, 1<<20) }), false},
		{HookClone, "FICLONE onto an existing empty file", onFile(clone, func(fd int) error {
			sfh, err := os.Open(src)
			if err != nil {
				return err
			}
			defer sfh.Close()
			return unix.IoctlFileClone(fd, int(sfh.Fd()))
		}), false},
		{HookCopyRange, "clone onto an existing empty file", onFile(copied, func(fd int) error {
			sfh, err := os.Open(src)
			if err != nil {
				return err
			}
			defer sfh.Close()
			st, err := sfh.Stat()
			if err != nil {
				return err
			}
			n, err := unix.CopyFileRange(int(sfh.Fd()), nil, fd, nil, int(st.Size()), 0)
			if err == nil && int64(n) != st.Size() {
				err = fmt.Errorf("copied %d of %d bytes", n, st.Size())
			}
			return err
		}), false},
		{HookPosixACL, "set", func() error { return unix.Setxattr(src, posixACL, namedUserACL(), 0) }, false},
		{HookPosixACL, "remove", func() error { return unix.Removexattr(src, posixACL) }, false},
		{HookNFS4ACL, "set the ACL it has", func() error {
			acl := make([]byte, 64<<10)
			n, err := unix.Getxattr(src, nfs4ACL, acl)
			if err != nil {
				return err
			}
			return unix.Setxattr(src, nfs4ACL, acl[:n], 0)
		}, false},
		{HookNFS4ACL, "set a malformed ACL", func() error { return unix.Setxattr(src, nfs4ACL, []byte("1"), 0) }, true},
		{HookTrustedXattr, "set", func() error { return unix.Setxattr(src, "trusted.spinwatch", []byte("1"), 0) }, false},
		{HookTrustedXattr, "create existing (EEXIST)", func() error {
			return unix.Setxattr(src, "trusted.spinwatch", []byte("2"), unix.XATTR_CREATE)
		}, true},
		{HookTrustedXattr, "remove", func() error { return unix.Removexattr(src, "trusted.spinwatch") }, false},
	} {
		if symbolOf(c.Report(), op.hook) == "" {
			t.Logf("%s %s: hook not attached on this kernel", op.hook, op.name)
			continue
		}
		err := op.do()
		if !op.failed && slices.Contains(mayRefuse, op.hook) && (errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.EXDEV)) {
			t.Logf("%s %s: unavailable on this dataset: %v", op.hook, op.name, err)
			continue
		}
		if (err != nil) != op.failed {
			t.Fatalf("%s %s: err %v, want failure %v", op.hook, op.name, err, op.failed)
		}
		s := drain()
		if op.hook == HookCopyRange && slices.ContainsFunc(s.Transfers, func(x Transfer) bool {
			return x.TGID == me && x.Dataset == ds && x.Op == OpWrite
		}) {
			t.Logf("%s %s: block cloning unavailable here, so it copied", op.hook, op.name)
			continue
		}
		var events, commits uint64
		for _, a := range s.Activity {
			if a.TGID == me && a.Dataset == ds && a.Op == OpWrite {
				events += a.Events
			}
		}
		for _, w := range s.TxgWriters {
			if w.TGID == me && w.Dataset == ds {
				if !w.Verified {
					t.Errorf("%s %s: unverified writer for TXG %d", op.hook, op.name, w.Txg)
				}
				commits += w.Commits
			}
		}
		t.Logf("%s %s: %d write events and %d commits", op.hook, op.name, events, commits)
		if s.HookCalls[op.hook] == 0 || events != 1 || (commits == 0) != op.failed {
			t.Errorf("%s %s: %d calls, %d write events and %d writer commits by us on %s", op.hook, op.name, s.HookCalls[op.hook], events, commits, ds.Name)
		}
	}
}

// namedUserACL is a system.posix_acl_access value that a file mode cannot express.
func namedUserACL() []byte {
	const none = 0xffffffff
	acl := binary.LittleEndian.AppendUint32(nil, 2) // POSIX_ACL_XATTR_VERSION
	for _, e := range []struct {
		tag, perm uint16
		id        uint32
	}{{0x01, 6, none}, {0x02, 4, 1000}, {0x04, 4, none}, {0x10, 4, none}, {0x20, 0, none}} {
		acl = binary.LittleEndian.AppendUint16(acl, e.tag)
		acl = binary.LittleEndian.AppendUint16(acl, e.perm)
		acl = binary.LittleEndian.AppendUint32(acl, e.id)
	}
	return acl
}

// returnHooks is how many return probes the parts attach given the entries that attached.
func returnHooks(r Report, parts ...part) (n int) {
	for _, p := range parts {
		for _, spec := range partHooks[p] {
			if spec.kind == kretprobe && symbolOf(r, spec.entry) != "" {
				n++
			}
		}
	}
	return n
}

func symbolOf(r Report, h Hook) string {
	for _, x := range r.Hooks {
		if x.Hook == h {
			return x.Symbol
		}
	}
	return ""
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
