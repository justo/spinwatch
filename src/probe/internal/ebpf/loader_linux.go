//go:build linux && amd64

package ebpf

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/rlimit"
	"golang.org/x/sys/unix"
)

// Config is what Open needs. A nil Log discards. Bytes and TxgWriters switch the optional units.
type Config struct {
	Log        *slog.Logger
	Bytes      bool
	TxgWriters bool
}

func (cfg Config) units() []Unit {
	var units []Unit
	if cfg.Bytes {
		units = append(units, UnitBytes)
	}
	if cfg.TxgWriters {
		units = append(units, UnitTxgWriters)
	}
	return units
}

// Capture is the loaded, attached sensor set; its methods are safe from any goroutine.
type Capture struct {
	collector        // its mu guards every field below after Open returns
	log              *slog.Logger
	maps             spinwatchMaps
	shared           map[string]*ebpf.Map // the same maps by name, for loading each program group
	programs         map[string]*ebpf.Program
	loadErrs         map[string]error // optional load groups that failed, by group name
	links            []io.Closer
	partLinks        map[part][]io.Closer
	inner            []*ebpf.Map
	report           Report
	txgCheck         TxgCheck
	tracefs          *os.File
	tracefsErr       error
	removeEvent      func(event string) error
	staleEvents      []string // return probe events this capture created and could not remove yet
	staleErr         error
	spec             *ebpf.CollectionSpec
	attached         map[Hook]string
	writerMaps       []*ebpf.Map
	writerGeneration uint32
	setWriterGate    func(generation uint32) error
	writerStarted    uint64
	writerSettled    uint64
	writerLossFrom   uint64
	writerLossTo     uint64
	bytes            bool
}

// Open loads the programs, attaches every hook and runs the exec self-test. On failure it
// closes whatever it attached and returns an *OpenError whose Report says why.
func Open(cfg Config) (*Capture, error) {
	c := &Capture{log: cfg.Log, programs: map[string]*ebpf.Program{}, partLinks: map[part][]io.Closer{}}
	c.setWriterGate = func(generation uint32) error { return c.maps.WriterControl.Put(uint32(0), generation) }
	c.removeEvent = func(event string) error { return writeTraceProbe(c.tracefs, "-:"+event) }
	if c.log == nil {
		c.log = slog.New(slog.DiscardHandler)
	}
	fail := func(r Report, err error) (*Capture, error) {
		c.Close()
		c.log.Warn("ebpf capture unavailable", "reason", r.Reason)
		return nil, &OpenError{Report: r, Err: err}
	}

	if err := c.load(cfg); err != nil {
		return fail(verdict(err, nil, nil, nil), err)
	}
	links, hooks, err := attachHooks(coreHooks, nil, c.attach)
	c.links = links
	if err != nil {
		return fail(verdict(nil, hooks, err, nil), err)
	}
	if err := c.selfTest(); err != nil {
		return fail(verdict(nil, hooks, nil, err), err)
	}
	c.report = verdict(nil, hooks, nil, nil)
	c.attached = symbols(hooks)
	c.report.WriterState = WriterOff
	c.removeLeftEvents()
	if cfg.Bytes {
		c.startUnits([]Unit{UnitBytes}, c.attached)
	}
	if cfg.TxgWriters {
		c.SetTxgWriters(true)
	}
	for _, h := range hooks {
		c.log.Debug("ebpf hook", "hook", h.Hook, "symbol", h.Symbol, "err", h.Err)
	}
	c.log.Info("ebpf capture attached", "verdict", c.report.Verdict, "detail", c.report.Reason, "units", c.report.Units, "return_probes", c.report.ReturnProbes)
	return c, nil
}

// load sets the unit switches, creates the maps, loads each program group against them and
// points each stream at its first buffer.
func (c *Capture) load(cfg Config) error {
	if err := rlimit.RemoveMemlock(); err != nil {
		return memlockError(err)
	}
	spec, err := loadSpinwatch()
	if err != nil {
		return err
	}
	if err := spec.Variables["count_bytes"].Set(cfg.Bytes); err != nil {
		return err
	}
	c.spec, c.bytes = spec, cfg.Bytes
	if err := c.loadMaps(spec); err != nil {
		return fmt.Errorf("maps: %w", err)
	}
	c.loadErrs, err = loadAll(loadPlan(Config{Bytes: cfg.Bytes}.units()), func(programs []string) error {
		return c.loadPrograms(spec, programs)
	})
	if err != nil {
		return err
	}

	c.collector = collector{
		decode:    decoder{datasets: newBindings[Dataset](), pools: newBindings[string]()},
		mono:      monotonicNow,
		now:       time.Now,
		counters:  c.readCounters,
		devSample: c.readDevSample,
		lossSince: monotonicNow(),
	}
	if cfg.Bytes {
		c.stash = kernelStash{c.maps.ZplCalls}
	}
	if c.activity, err = newStream[spinwatchActivityKey, perCPU](&c.inner, spec, StreamActivity, c.maps.Activity); err != nil {
		return err
	}
	if c.diskReads, err = newStream[spinwatchDiskReadKey, perCPU](&c.inner, spec, StreamDiskReads, c.maps.DiskReads); err != nil {
		return err
	}
	if c.txgSyncs, err = newStream[spinwatchTxgKey, perCPU](&c.inner, spec, StreamTxgSyncs, c.maps.TxgSyncs); err != nil {
		return err
	}
	if c.execs, err = newStream[spinwatchExecKey, spinwatchExecRecord](&c.inner, spec, StreamExecs, c.maps.Execs); err != nil {
		return err
	}
	if cfg.Bytes {
		if c.transfers, err = newStream[spinwatchActivityKey, perCPU](&c.inner, spec, StreamBytes, c.maps.Bytes); err != nil {
			return err
		}
	}
	return nil
}

// loadMaps creates every map once, so each program group loads against the same maps.
func (c *Capture) loadMaps(spec *ebpf.CollectionSpec) error {
	mapsOnly := spec.Copy()
	mapsOnly.Programs = nil
	coll, err := ebpf.NewCollection(mapsOnly)
	if err != nil {
		return err
	}
	defer coll.Close() // what Assign does not take: the data sections, which each group creates for itself
	c.shared = map[string]*ebpf.Map{}
	for name, m := range coll.Maps {
		if !strings.HasPrefix(name, ".") {
			c.shared[name] = m
		}
	}
	return coll.Assign(&c.maps)
}

// loadPrograms verifies and loads the named programs against the shared maps.
func (c *Capture) loadPrograms(spec *ebpf.CollectionSpec, names []string) error {
	s := spec.Copy()
	for name := range s.Programs {
		if !slices.Contains(names, name) {
			delete(s.Programs, name)
		}
	}
	coll, err := ebpf.NewCollectionWithOptions(s, ebpf.CollectionOptions{MapReplacements: c.shared})
	if err != nil {
		var ve *ebpf.VerifierError
		if errors.As(err, &ve) {
			c.log.Debug("ebpf verifier log", "programs", names, "log", fmt.Sprintf("%+v", ve))
		}
		return err
	}
	maps.Copy(c.programs, coll.Programs)
	coll.Programs = nil
	coll.Close() // only its own handles on the shared maps
	return nil
}

func newStream[K, V any](owned *[]*ebpf.Map, spec *ebpf.CollectionSpec, name Stream, outer *ebpf.Map) (*stream[K, V], error) {
	inner := spec.Maps[string(name)].InnerMap
	var bufs [2]mapBuffer[K, V]
	for i := range bufs {
		m, err := ebpf.NewMap(inner)
		if err != nil {
			return nil, fmt.Errorf("%s buffer: %w", name, err)
		}
		*owned = append(*owned, m)
		bufs[i] = mapBuffer[K, V]{m}
	}
	s := &stream[K, V]{
		name:    name,
		install: func(b buffer[K, V]) error { return outer.Put(uint32(0), b.(mapBuffer[K, V]).m) },
		live:    bufs[0],
		spare:   bufs[1],
		mono:    monotonicNow,
	}
	if err := s.install(s.live); err != nil {
		return nil, fmt.Errorf("%s: install first buffer: %w", name, err)
	}
	s.through = monotonicNow()
	return s, nil
}

// startUnits attaches the parts the units need. A unit with a part down is reported off and
// its stream removed; a part no unit still needs is closed.
func (c *Capture) startUnits(units []Unit, attached map[Hook]string) {
	down := map[part]error{}
	for _, p := range partsFor(units) {
		if err := c.loadErrs[string(p)]; err != nil {
			down[p] = fmt.Errorf("%s: load: %w", p, err)
			continue
		}
		links, err := attachPart(p, attached, c.attach)
		if err != nil {
			down[p] = err
			continue
		}
		c.partLinks[p] = links
	}
	var on []Unit
	for _, u := range units {
		status := unitStatus(u, down)
		c.report.Units = append(c.report.Units, status)
		if status.On {
			on = append(on, u)
			continue
		}
		c.transfers = nil
		c.log.Warn("ebpf unit unavailable", "unit", u, "reason", status.Reason)
	}
	needed := partsFor(on)
	for _, p := range partsFor(units) {
		links := c.partLinks[p]
		if !slices.Contains(needed, p) {
			closeAll(links)
			delete(c.partLinks, p)
			continue
		}
		for _, l := range links {
			if ret, ok := l.(returnLink); ok {
				c.report.ReturnProbes = append(c.report.ReturnProbes, ret.status)
			}
		}
	}
}

func (c *Capture) attach(spec hookSpec, symbol string) (io.Closer, error) {
	prog := c.programs[spec.program]
	if prog == nil {
		if err := c.loadErrs[spec.program]; err != nil {
			return nil, fmt.Errorf("load: %w", err)
		}
		return nil, fmt.Errorf("program %s not loaded", spec.program)
	}
	switch spec.kind {
	case rawTracepoint:
		return link.AttachRawTracepoint(link.RawTracepointOptions{Name: symbol, Program: prog})
	case kretprobe:
		return c.attachReturn(spec.hook, symbol, prog)
	}
	return link.Kprobe(symbol, prog, nil)
}

// selfTest runs the exec program once in the probe's own context (BPF_PROG_TEST_RUN) and
// checks the row a drain returns against /proc. It touches no pool. The drain is discarded.
func (c *Capture) selfTest() error {
	self, err := readSelfProc()
	if err != nil {
		return fmt.Errorf("read /proc/self: %w", err)
	}
	if _, err := c.programs["sched_process_exec"].Run(&ebpf.RunOptions{}); err != nil {
		return fmt.Errorf("test-run exec program: %w", err)
	}
	snap := c.drain()
	if err := snap.Errors[StreamExecs]; err != nil {
		return fmt.Errorf("drain: %w", err)
	}
	return checkSelfExec(snap.Execs, self)
}

// Report is what Open found, updated when a unit stops. The copy returned never changes.
func (c *Capture) Report() Report {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.report.clone()
}

// Drain swaps every stream's buffer and returns what the old ones held. Call it about once a
// second from one goroutine. It also runs TxgCheck, stops txg_writers if it fails and retries
// unfinished return probe removals.
func (c *Capture) Drain() Snapshot {
	c.mu.Lock()
	defer c.mu.Unlock()
	defer c.retryCleanup()
	at := readAnchor(c.mono, c.now)
	running := c.txgWriters != nil && c.writersRunning()
	settled, settledErr := uint64(0), error(nil)
	if running {
		settled, settledErr = writerSettledAt(c.stash, c.writerGeneration, c.mono())
	}
	snap := c.drainLocked(at)
	if c.txgWriters == nil {
		return snap
	}
	if running && (snap.Dropped[StreamTxgWriters] > 0 || snap.Errors[StreamTxgWriters] != nil) {
		c.loseWriters()
	}
	lost, why := c.txgCheck.Observe(&snap)
	// Core drops unverified rows, so their TXGs' writer sets are incomplete.
	unverified := slices.ContainsFunc(snap.TxgWriters, func(w TxgWriter) bool { return !w.Verified })
	if (lost > 0 || unverified) && running {
		c.loseWriters()
	}
	if why != "" {
		snap.TxgWriters = nil
		snap.Errors[StreamTxgWriters] = errors.New("unit stopped: " + why)
		if c.writersRunning() {
			_ = c.stopWriters()
			c.writerStatus(WriterFailed, why)
		}
	}
	if c.writerLossFrom != 0 {
		snap.WriterLossFrom, snap.WriterLossTo = at.wallOf(c.writerLossFrom), at.wallOf(c.writerLossTo)
		c.writerLossFrom, c.writerLossTo = 0, 0
	}
	if c.writersRunning() {
		if settledErr == nil {
			c.writerSettled = max(c.writerSettled, settled)
		}
		snap.WritersSettled = at.wallOf(c.writerSettled)
	} else {
		c.releaseWriterStream()
	}
	return snap
}

// SetWatchedDatasets makes the ZPL hooks count exactly these datasets.
func (c *Capture) SetWatchedDatasets(ds []Dataset) error {
	if err := checkDatasets(ds); err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return ErrClosed
	}
	return syncFilter(c.decode.datasets, ds, func(d Dataset) uint32 { return d.Dev.kernel() }, filterMap[uint32]{c.maps.WatchedDatasets})
}

// SetWatchedPools makes zio_read and spa_sync count exactly these pools. One name that cannot
// be watched refuses the whole call and changes nothing.
func (c *Capture) SetWatchedPools(names []string) error {
	for _, n := range names {
		if _, err := poolKey(n); err != nil {
			return err
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return ErrClosed
	}
	if err := syncFilter(c.decode.pools, names, mustPoolKey, filterMap[[poolNameLen]byte]{c.maps.WatchedPools}); err != nil {
		return err
	}
	c.txgCheck.Retain(names)
	return nil
}

// Close detaches every hook and frees every map. Safe on a partly opened Capture and while
// another goroutine drains; a later Drain returns an empty snapshot.
func (c *Capture) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	c.activity, c.diskReads, c.txgSyncs, c.execs, c.transfers, c.txgWriters = nil, nil, nil, nil, nil, nil
	errs := []error{closeAll(c.links), c.releaseWriterStream()}
	for _, links := range c.partLinks {
		errs = append(errs, closeAll(links))
	}
	errs = append(errs, c.finishRemovals())
	if c.tracefs != nil {
		errs = append(errs, c.tracefs.Close())
		c.tracefs = nil
	}
	for _, p := range c.programs {
		errs = append(errs, p.Close())
	}
	for _, m := range c.inner {
		errs = append(errs, m.Close())
	}
	errs = append(errs, c.maps.Close())
	c.links, c.partLinks, c.programs, c.inner = nil, nil, nil, nil
	return errors.Join(errs...)
}

func (c *Capture) readCounters() (calls, drops, skips []uint64, err error) {
	if calls, err = sumPerCPU(c.maps.HookCalls, uint32(hookCount)); err != nil {
		return nil, nil, nil, err
	}
	if drops, err = sumPerCPU(c.maps.Drops, uint32(dropCount)); err != nil {
		return nil, nil, nil, err
	}
	skips, err = c.readSkips()
	return calls, drops, skips, err
}

// readSkips is how often the kernel did not run each hook's program because its CPU was already
// inside a BPF operation (README, "Loss"). Only the kernel can count these.
func (c *Capture) readSkips() ([]uint64, error) {
	skips := make([]uint64, hookCount)
	for h, name := range programOf {
		p := c.programs[name]
		if p == nil {
			continue
		}
		stats, err := p.Stats()
		if err != nil {
			return nil, fmt.Errorf("%s: %w", name, err)
		}
		skips[h] = stats.RecursionMisses
	}
	return skips, nil
}

func sumPerCPU(m *ebpf.Map, n uint32) ([]uint64, error) {
	out := make([]uint64, n)
	for i := uint32(0); i < n; i++ {
		var values []uint64
		if err := m.Lookup(i, &values); err != nil {
			return nil, err
		}
		for _, v := range values {
			out[i] += v
		}
	}
	return out, nil
}

func (c *Capture) readDevSample() (uint32, error) {
	var dev uint32
	err := c.maps.DevSample.Lookup(uint32(0), &dev)
	return dev, err
}

// mapBuffer is an inner hash in the kernel. For a per-CPU hash V is a slice, one entry per CPU.
type mapBuffer[K, V any] struct{ m *ebpf.Map }

func (b mapBuffer[K, V]) readAll() ([]row[K, V], error) {
	var rows []row[K, V]
	var key K
	var value V
	it := b.m.Iterate()
	for it.Next(&key, &value) {
		rows = append(rows, row[K, V]{key, value})
		var fresh V // per-CPU values decode into a slice; never share its backing array
		value = fresh
	}
	return rows, it.Err()
}

func (b mapBuffer[K, V]) deleteKeys(keys []K) error {
	if len(keys) == 0 {
		return nil
	}
	if _, err := b.m.BatchDelete(keys, nil); !errors.Is(err, ebpf.ErrNotSupported) {
		return err
	}
	var errs []error
	for _, k := range keys {
		if err := b.m.Delete(k); err != nil && !errors.Is(err, ebpf.ErrKeyNotExist) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// kernelStash is zpl_calls as the sweep sees it.
type kernelStash struct{ m *ebpf.Map }

func (s kernelStash) entries() (map[uint32]spinwatchZplCall, error) {
	out := map[uint32]spinwatchZplCall{}
	var tid uint32
	var call spinwatchZplCall
	it := s.m.Iterate()
	for it.Next(&tid, &call) {
		out[tid] = call
	}
	return out, it.Err()
}

func (s kernelStash) remove(tid uint32) (bool, error) {
	err := s.m.Delete(tid)
	if errors.Is(err, ebpf.ErrKeyNotExist) {
		return false, nil
	}
	return err == nil, err
}

// filterMap is a userspace-written filter table (watched_datasets, watched_pools).
type filterMap[K any] struct{ m *ebpf.Map }

func (f filterMap[K]) Put(key K, id uint32) error { return f.m.Put(key, id) }

func (f filterMap[K]) Delete(key K) error {
	if err := f.m.Delete(key); err != nil && !errors.Is(err, ebpf.ErrKeyNotExist) {
		return err
	}
	return nil
}

// monotonicNow is CLOCK_MONOTONIC, the clock bpf_ktime_get_ns reads.
func monotonicNow() uint64 {
	var ts unix.Timespec
	_ = unix.ClockGettime(unix.CLOCK_MONOTONIC, &ts)
	return uint64(ts.Nano())
}
