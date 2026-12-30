//go:build linux && amd64

package ebpf

import (
	"bytes"
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

// livePool is the pool SPINWATCH_EBPF_POOL names. The test skips when it names none.
func livePool(t *testing.T) string {
	t.Helper()
	pool := os.Getenv("SPINWATCH_EBPF_POOL")
	if pool == "" {
		t.Skip("set SPINWATCH_EBPF_POOL to a pool on a test machine")
	}
	return pool
}

func run(t *testing.T, name string, args ...string) string {
	t.Helper()
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		t.Fatalf("%s %s: %v: %s", name, strings.Join(args, " "), err, out)
	}
	return strings.TrimSpace(string(out))
}

// testDataset creates a dataset for one test and destroys it when the test ends.
func testDataset(t *testing.T, pool string, props ...string) (dir, name string) {
	t.Helper()
	name = pool + "/spinwatch-test-" + strings.ToLower(rand.Text())
	args := []string{"create"}
	for _, p := range props {
		args = append(args, "-o", p)
	}
	run(t, "zfs", append(args, name)...)
	t.Cleanup(func() { run(t, "zfs", "destroy", name) })
	return run(t, "zfs", "get", "-H", "-o", "value", "mountpoint", name), name
}

// checkMountinfoDevice checks that mountinfo gives the dataset the device its files have, and gives it to no other.
func checkMountinfoDevice(t *testing.T, ds Dataset) {
	t.Helper()
	mounts, err := mounttable.Read("/proc/self/mountinfo")
	must(t, err)
	found := false
	for _, m := range mounts {
		if m.FSType != "zfs" {
			continue
		}
		dev, err := ParseDev(m.Device)
		must(t, err)
		if (m.Source == ds.Name) != (dev == ds.Dev) {
			t.Errorf("mountinfo has %s on device %s; the test dataset's files are on %s", m.Source, dev, ds.Dev)
		}
		found = found || m.Source == ds.Name
	}
	if !found {
		t.Errorf("%s is not in mountinfo", ds.Name)
	}
}

func TestDiskReadsAreARCMissesOnZFS(t *testing.T) {
	dir, name := testDataset(t, livePool(t), "primarycache=metadata", "prefetch=none", "recordsize=128K", "compression=lz4", "atime=off")
	c := openOrSkip(t, Config{})
	ds := watch(t, c, dir, name)
	me := uint32(os.Getpid())

	const records, record = 64, 128 << 10
	data := make([]byte, records*record)
	_, _ = rand.Read(data)
	path := filepath.Join(dir, "records")
	must(t, os.WriteFile(path, data, 0o600))
	// 4 KiB of one byte compresses into the block pointer itself, so reading it needs no disk.
	embedded := make([]string, records)
	for i := range embedded {
		embedded[i] = filepath.Join(dir, "embedded-"+strconv.Itoa(i))
		must(t, os.WriteFile(embedded[i], bytes.Repeat([]byte("x"), 4096), 0o600))
	}
	run(t, "zpool", "sync", ds.Pool())

	misses := func() (ours, pool uint64, firstOurs bool, calls uint64) {
		s := c.Drain()
		var first time.Time
		for _, r := range s.DiskReads {
			if r.Pool != ds.Pool() {
				continue
			}
			pool += r.Events
			if r.TGID == me {
				ours += r.Events
			}
			if first.IsZero() || r.First.Before(first) {
				first, firstOurs = r.First, r.TGID == me
			}
		}
		return ours, pool, firstOurs, s.HookCalls[HookZioRead]
	}

	readAll(t, path) // caches the metadata
	misses()
	readAll(t, path)
	if ours, pool, _, _ := misses(); ours != records {
		t.Errorf("%d uncached records: %d disk reads by us, %d on the pool", records, ours, pool)
	}

	for _, path := range embedded {
		readAll(t, path)
	}
	misses()
	for _, path := range embedded {
		readAll(t, path)
	}
	if ours, _, _, calls := misses(); ours != 0 || calls < records {
		t.Errorf("%d embedded blocks: %d disk reads by us in %d zio_read calls, want none in at least %d", records, ours, calls, records)
	}

	run(t, "zfs", "set", "primarycache=all", "prefetch=all", name)
	misses()
	readAll(t, path)
	// ZFS 2.3.0 issues most prefetch reads from z_rd_int, so only the pool total and the first miss are ours to check.
	if ours, pool, firstOurs, _ := misses(); ours == 0 || !firstOurs || pool < records*9/10 {
		t.Errorf("cold read of %d records with prefetch: %d disk reads, %d by us, first ours %v", records, pool, ours, firstOurs)
	}
	readAll(t, path)
	if ours, _, _, _ := misses(); ours != 0 {
		t.Errorf("cached read: %d disk reads by us", ours)
	}
}

func TestEverySyncedTxgIsSeenOnceOnZFS(t *testing.T) {
	dir, name := testDataset(t, livePool(t))
	c := openOrSkip(t, Config{})
	ds := watch(t, c, dir, name)
	c.Drain()

	seen, recorded := map[uint64]int{}, map[uint64]bool{}
	for i := range 20 {
		must(t, os.WriteFile(filepath.Join(dir, "a"), []byte{byte(i)}, 0o600))
		run(t, "zpool", "sync", ds.Pool())
		for _, s := range c.Drain().TxgSyncs {
			if s.Pool == ds.Pool() {
				seen[s.Txg]++
			}
		}
		// ZFS's own record of the txgs it synced, which keeps only the last 100.
		kstat, err := os.ReadFile("/proc/spl/kstat/zfs/" + ds.Pool() + "/txgs")
		must(t, err)
		for line := range strings.Lines(string(kstat)) {
			if fields := strings.Fields(line); len(fields) > 3 && (fields[2] == "S" || fields[2] == "C") { // syncing or committed
				txg, err := strconv.ParseUint(fields[0], 10, 64)
				must(t, err)
				recorded[txg] = true
			}
		}
	}
	if len(seen) < 20 {
		t.Fatalf("%d txgs seen syncing in 20 pool syncs: %v", len(seen), seen)
	}

	var txgs []uint64
	for txg := range seen {
		txgs = append(txgs, txg)
	}
	for txg := slices.Min(txgs); txg <= slices.Max(txgs); txg++ {
		if seen[txg] != 1 || !recorded[txg] {
			t.Errorf("txg %d: seen syncing %d times, in the pool's kstat %v", txg, seen[txg], recorded[txg])
		}
	}
}

// TestEveryReadAndWriteCallIsSeenOnZFS catches a ZFS that serves one of these calls without zpl_iter_read or zpl_iter_write.
func TestEveryReadAndWriteCallIsSeenOnZFS(t *testing.T) {
	dir, name := testDataset(t, livePool(t), "recordsize=128K", "atime=off")
	c := openOrSkip(t, Config{Bytes: true, TxgWriters: true})
	ds := watch(t, c, dir, name)
	me := uint32(os.Getpid())

	const size, piped = 256 << 10, 32 << 10 // a pipe holds 64 KiB
	buf, err := unix.Mmap(-1, 0, size, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_PRIVATE|unix.MAP_ANONYMOUS)
	must(t, err) // page-aligned, for O_DIRECT
	defer unix.Munmap(buf)
	_, _ = rand.Read(buf)
	open := func(path string, flags int) int {
		fd, err := unix.Open(path, flags|unix.O_CLOEXEC, 0o600)
		must(t, err)
		t.Cleanup(func() { unix.Close(fd) })
		return fd
	}
	src, dst := filepath.Join(dir, "src"), filepath.Join(dir, "dst")
	must(t, os.WriteFile(src, buf, 0o600))
	must(t, os.WriteFile(dst, buf, 0o600))
	in, out := open(src, unix.O_RDONLY), open(dst, unix.O_WRONLY)
	null := open("/dev/null", unix.O_WRONLY)
	var pipe [2]int
	must(t, unix.Pipe2(pipe[:], unix.O_CLOEXEC))
	defer unix.Close(pipe[0])
	defer unix.Close(pipe[1])
	halves := [][]byte{buf[:size/2], buf[size/2:]}
	run(t, "zpool", "sync", ds.Pool())
	c.Drain()

	for _, call := range []struct {
		name string
		op   Op
		want int
		do   func() (int, error)
	}{
		{"pread", OpRead, size, func() (int, error) { return unix.Pread(in, buf, 0) }},
		{"preadv", OpRead, size, func() (int, error) { return unix.Preadv(in, halves, 0) }},
		{"O_DIRECT pread", OpRead, size, func() (int, error) { return unix.Pread(open(src, unix.O_RDONLY|unix.O_DIRECT), buf, 0) }},
		{"sendfile from", OpRead, size, func() (int, error) { return unix.Sendfile(null, in, new(int64), size) }},
		{"splice from", OpRead, piped, func() (int, error) {
			n, err := unix.Splice(in, new(int64), pipe[1], nil, piped, 0)
			return int(n), err
		}},
		{"splice to", OpWrite, piped, func() (int, error) { // drains what "splice from" left in the pipe
			n, err := unix.Splice(pipe[0], nil, out, new(int64), piped, 0)
			return int(n), err
		}},
		{"sendfile to", OpWrite, size, func() (int, error) { return unix.Sendfile(out, in, new(int64), size) }},
		{"pwrite", OpWrite, size, func() (int, error) { return unix.Pwrite(out, buf, 0) }},
		{"pwritev2 RWF_DSYNC", OpWrite, size, func() (int, error) { return unix.Pwritev2(out, halves, 0, unix.RWF_DSYNC) }},
		{"O_DIRECT pwrite", OpWrite, size, func() (int, error) { return unix.Pwrite(open(dst, unix.O_WRONLY|unix.O_DIRECT), buf, 0) }},
	} {
		n, err := call.do()
		if err != nil || n != call.want {
			t.Fatalf("%s: %d of %d bytes: %v", call.name, n, call.want, err)
		}
		s := c.Drain()
		var done, commits uint64
		for _, x := range s.Transfers {
			if x.TGID == me && x.Dataset == ds && x.Op == call.op {
				done += x.Bytes
			}
		}
		for _, w := range s.TxgWriters {
			if w.TGID == me && w.Dataset == ds && w.Verified {
				commits += w.Commits
			}
		}
		if done != uint64(n) || (commits > 0) != (call.op == OpWrite) {
			t.Errorf("%s of %d bytes: saw %d bytes and %d verified commits", call.name, n, done, commits)
		}
	}
}
