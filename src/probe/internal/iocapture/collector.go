package iocapture

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"sync/atomic"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

type Status struct {
	Backend      string           `json:"backend"`
	Available    bool             `json:"available"`
	Reason       string           `json:"reason,omitempty"`
	Verdict      ebpf.Verdict     `json:"verdict,omitempty"`
	MissingHooks []string         `json:"missing_hooks,omitempty"`
	DevCheck     ebpf.CheckResult `json:"dev_check,omitempty"`
	Enhanced     EnhancedTracing  `json:"-"`
	hooks        []HookHealth
}

type EnhancedTracing struct {
	Requested bool             `json:"requested"`
	State     ebpf.WriterState `json:"state"`
	SinceMS   int64            `json:"since_ms"`
	Reason    string           `json:"reason,omitempty"`
}

type kernelCapture interface {
	SetWatchedPools([]string) error
	SetWatchedDatasets([]ebpf.Dataset) error
	Drain() ebpf.Snapshot
	SetTxgWriters(bool)
	Report() ebpf.Report
	Close() error
}

type Config struct {
	Requested       bool
	PreflightFailed bool
	// Topology lists imported pools and whether discovery is current.
	Topology   func() (pools map[string]Rotation, current bool)
	Attributor InstanceAttributor
	OnActive   func(bool)
	Log        *slog.Logger
}

type Collector struct {
	cfg         Config
	feed        *feedBuffer
	health      *healthRing
	served      atomic.Uint64
	status      atomic.Pointer[Status]
	excluded    atomic.Pointer[map[string]bool]
	wantWriters atomic.Bool
	processes   processCache

	open       func(ebpf.Config) (kernelCapture, error)
	readMounts func() ([]mounttable.Mount, error)
	now        func() time.Time
	interval   time.Duration
}

func New(cfg Config) *Collector {
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	c := &Collector{
		cfg:        cfg,
		processes:  processCache{attributor: cfg.Attributor},
		open:       func(cfg ebpf.Config) (kernelCapture, error) { return ebpf.Open(cfg) },
		readMounts: func() ([]mounttable.Mount, error) { return mounttable.Read("/proc/1/mountinfo") },
		now:        time.Now, interval: time.Second,
	}
	reason := "SPINWATCH_EBPF is disabled"
	if cfg.Requested {
		reason = "eBPF waiting for monitored pool discovery"
		if cfg.PreflightFailed {
			reason = "probe preflight failed"
		} else {
			c.feed = newFeed(feedCapacity, time.Now())
			c.health = newHealthRing(healthCapacity, time.Now())
		}
	}
	state := ebpf.WriterUnsupported
	if c.feed != nil {
		state = ebpf.WriterOff
	}
	c.status.Store(&Status{
		Backend: "fanotify", Reason: reason,
		Enhanced: EnhancedTracing{State: state, SinceMS: c.now().UnixMilli(), Reason: reason},
	})
	return c
}

func (c *Collector) Status() Status {
	status := *c.status.Load()
	status.Enhanced.Requested = c.wantWriters.Load()
	return status
}

func (c *Collector) SetEnhancedTracing(enabled bool) { c.wantWriters.Store(enabled) }

func (c *Collector) ExcludePools(pools map[string]bool) {
	excluded := maps.Clone(pools)
	c.excluded.Store(&excluded)
}

func (c *Collector) exclusions() map[string]bool {
	if excluded := c.excluded.Load(); excluded != nil {
		return *excluded
	}
	return nil
}

func (c *Collector) Query(from, to int64, writerBounds ...Gap) Feed {
	return c.feed.read(0, &Gap{FromMS: from, ToMS: to}, c.now().Add(-feedAge).UnixMilli(), c.exclusions(), writerBounds...)
}

func (c *Collector) Drain(since uint64) Feed {
	feed := c.feed.read(since, nil, c.now().Add(-feedAge).UnixMilli(), c.exclusions())
	c.served.Store(feed.NextSeq)
	return feed
}

func (c *Collector) Run(ctx context.Context) {
	if c.feed == nil {
		return
	}
	ticker := time.NewTicker(c.interval)
	defer ticker.Stop()
	for {
		if _, current := c.cfg.Topology(); current && c.excluded.Load() != nil && ctx.Err() == nil {
			c.run(ctx, ticker.C)
			return
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return
		}
	}
}

func (c *Collector) run(ctx context.Context, ticks <-chan time.Time) {
	kernel, err := c.open(ebpf.Config{Log: c.cfg.Log})
	if err != nil {
		report := ebpf.Report{Verdict: ebpf.VerdictFailed, Reason: err.Error()}
		var openErr *ebpf.OpenError
		if errors.As(err, &openErr) {
			report = openErr.Report
		}
		c.publish(report, "", report.Reason, false)
		return
	}

	var devCheck ebpf.DevCheck
	devResult := ebpf.CheckPending
	var installed filters
	var started, lastTopology, lastDrain time.Time
	var through int64
	reason := "probe shutting down"
	defer func() {
		if err := kernel.Close(); err != nil {
			c.cfg.Log.Warn("eBPF capture close failed", "err", err)
		}
		if !started.IsZero() {
			now := c.now()
			from := max(started.UnixMilli(), through+1)
			c.feed.record(nil, started.UnixMilli()+1, through, now.Add(-feedAge).UnixMilli(),
				[]Gap{{FromMS: from, ToMS: max(from, now.UnixMilli())}}, 0, false)
			c.feed.settleWriters(0)
		}
		c.publish(kernel.Report(), devResult, reason, false)
		if ctx.Err() == nil {
			c.cfg.Log.Warn("eBPF capture stopped", "reason", reason)
		}
	}()

	uncertain := false
	requested := false
	var writersActive bool
	var calibratedWriters map[string]bool
	for ctx.Err() == nil {
		sampledAt := c.now()
		hdd, current := c.cfg.Topology()
		if !current && started.IsZero() {
			select {
			case <-ctx.Done():
				return
			case <-ticks:
				continue
			}
		}
		var gaps []Gap
		var devs map[ebpf.Dev]bool
		reset := false
		scopeUncertain := !current
		if current {
			desired, observed, unknown, err := c.topology(hdd)
			if err != nil {
				reason = err.Error()
				return
			}
			devs = observed
			scopeUncertain = unknown
			if started.IsZero() || !installed.equal(desired) {
				if err := installFilters(kernel, desired); err != nil {
					reason = err.Error()
					return
				}
				installed = desired
				now := c.now()
				if started.IsZero() {
					started = now
				} else {
					gaps = append(gaps, Gap{FromMS: lastTopology.UnixMilli(), ToMS: now.UnixMilli()})
				}
			}
			if !lastTopology.IsZero() && (scopeUncertain || uncertain) {
				gaps = append(gaps, Gap{FromMS: lastTopology.UnixMilli(), ToMS: sampledAt.UnixMilli()})
			}
			lastTopology = sampledAt
		}

		if target := c.wantWriters.Load(); target != requested {
			kernel.SetTxgWriters(target)
			requested = target
		}
		drainStart := c.now()
		snapshot := kernel.Drain()
		report := kernel.Report()
		summary := summarize(snapshot, report.WriterState, c.now().Sub(drainStart))
		if err := mandatoryFailure(snapshot); err != nil {
			summary.Feed = c.feed.backlog(c.served.Load())
			c.health.add(summary)
			reason = err.Error()
			return
		}
		if len(devs) != 0 {
			devResult = devCheck.Observe(snapshot, devs)
		}
		if ok, why := ebpf.UseEBPF(report, devResult); !ok {
			summary.Feed = c.feed.backlog(c.served.Load())
			c.health.add(summary)
			reason = why
			return
		}

		if clockChanged(lastDrain, snapshot.At) {
			started = snapshot.At
			through = 0
			reset = true
			gaps = nil
			c.processes = processCache{attributor: c.cfg.Attributor}
			if !current {
				lastTopology = snapshot.At
			}
		}
		if !current {
			gaps = append(gaps, Gap{FromMS: lastTopology.UnixMilli(), ToMS: snapshot.At.UnixMilli()})
		}
		lastDrain = snapshot.At
		uncertain = scopeUncertain
		limit := sampledAt
		if !current {
			limit = snapshot.At
		}
		previousThrough := through
		through = max(through, commonThrough(snapshot, limit))
		gaps, dropped := snapshotLoss(snapshot, gaps, max(started.UnixMilli(), previousThrough+1))
		writerFrom := max(started.UnixMilli()+1, previousThrough+1)
		active := report.WriterState == ebpf.WriterOn || report.WriterState == ebpf.WriterPartial
		if writerFrom <= through {
			gap := Gap{FromMS: writerFrom, ToMS: through, Stream: ebpf.StreamTxgWriters, Reason: "inactive"}
			if !writersActive || !active || reset {
				gaps = append(gaps, gap)
			} else {
				for _, pool := range installed.pools {
					if !calibratedWriters[pool] || !snapshot.WriterCalibrated[pool] {
						gap.Pool = pool
						gaps = append(gaps, gap)
					}
				}
			}
		}
		writersActive, calibratedWriters = active, snapshot.WriterCalibrated
		rows := c.processes.rows(snapshot)
		excluded := c.exclusions()
		rows = slices.DeleteFunc(rows, func(row Row) bool { return excluded[row.Pool] })
		if reset {
			rows = nil
		}
		c.feed.record(rows, started.UnixMilli()+1, through, snapshot.At.Add(-feedAge).UnixMilli(), gaps, dropped, reset)
		var settled int64
		if active && !reset && !snapshot.WritersSettled.IsZero() {
			settled = snapshot.WritersSettled.UnixMilli() - 1 // a sync in the same millisecond may be later
		}
		c.feed.settleWriters(settled)
		summary.Writers.SettledMS = settled
		summary.Feed = c.feed.backlog(c.served.Load())
		c.health.add(summary)
		c.publish(report, devResult, "", true)
		select {
		case <-ctx.Done():
			return
		case <-ticks:
		}
	}
}

func (c *Collector) topology(hdd map[string]Rotation) (filters, map[ebpf.Dev]bool, bool, error) {
	mounts, err := c.readMounts()
	if err != nil {
		return filters{}, nil, false, fmt.Errorf("read host mountinfo: %w", err)
	}
	return watchedMounts(mounts, hdd, c.exclusions())
}

func installFilters(kernel kernelCapture, desired filters) error {
	if err := kernel.SetWatchedPools(desired.pools); err != nil {
		return fmt.Errorf("eBPF pool filters: %w", err)
	}
	if err := kernel.SetWatchedDatasets(desired.datasets); err != nil {
		return fmt.Errorf("eBPF dataset filters: %w", err)
	}
	return nil
}

var mandatoryStreams = []ebpf.Stream{ebpf.StreamActivity, ebpf.StreamDiskReads, ebpf.StreamTxgSyncs, ebpf.StreamExecs}

func mandatoryFailure(snapshot ebpf.Snapshot) error {
	for _, stream := range mandatoryStreams {
		if err := snapshot.Errors[stream]; err != nil {
			return fmt.Errorf("eBPF %s drain: %w", stream, err)
		}
		if snapshot.Through[stream].IsZero() {
			return fmt.Errorf("eBPF %s drain: stream unavailable", stream)
		}
	}
	return nil
}

func commonThrough(snapshot ebpf.Snapshot, limit time.Time) int64 {
	for _, stream := range mandatoryStreams[:3] {
		if at := snapshot.Through[stream]; at.Before(limit) {
			limit = at
		}
	}
	return limit.UnixMilli() - 1
}

func snapshotLoss(snapshot ebpf.Snapshot, gaps []Gap, from int64) ([]Gap, uint64) {
	var dropped uint64
	if !snapshot.WriterLossFrom.IsZero() {
		gaps = append(gaps, Gap{FromMS: snapshot.WriterLossFrom.UnixMilli(), ToMS: snapshot.WriterLossTo.UnixMilli(), Stream: ebpf.StreamTxgWriters})
	}
	for stream, n := range snapshot.Dropped {
		if n == 0 {
			continue
		}
		dropped += n
		gaps = append(gaps, Gap{FromMS: snapshot.DroppedSince.UnixMilli(), ToMS: snapshot.DroppedUntil.UnixMilli(), Stream: stream})
	}
	for stream, err := range snapshot.Errors {
		if err != nil {
			// The swap and loss sampling can take place after the snapshot's wall-clock anchor.
			to := max(snapshot.At.UnixMilli(), snapshot.Through[stream].UnixMilli(), snapshot.DroppedUntil.UnixMilli())
			gaps = append(gaps, Gap{FromMS: from, ToMS: to, Stream: stream})
		}
	}
	return gaps, dropped
}

func clockChanged(before, after time.Time) bool {
	if before.IsZero() {
		return false
	}
	wall := time.Duration(after.UnixNano() - before.UnixNano())
	return (wall-after.Sub(before)).Abs() > 5*time.Millisecond || wall < 0
}

func (c *Collector) publish(report ebpf.Report, dev ebpf.CheckResult, reason string, active bool) {
	backend := "fanotify"
	if active {
		backend = "ebpf"
		reason = report.Reason
	}
	status := &Status{Backend: backend, Available: active, Reason: reason, Verdict: report.Verdict, DevCheck: dev}
	status.hooks = hookHealth(ebpf.Report{})
	if active {
		status.hooks = hookHealth(report)
	}
	for _, hook := range report.Missing {
		status.MissingHooks = append(status.MissingHooks, hook.String())
	}
	prior := c.status.Load()
	state, writerReason := ebpf.WriterUnsupported, reason
	if active {
		state, writerReason = report.WriterState, report.WriterReason
		if state == "" {
			state = ebpf.WriterOff
		}
	}
	since := prior.Enhanced.SinceMS
	if state != prior.Enhanced.State {
		since = c.now().UnixMilli()
	}
	status.Enhanced = EnhancedTracing{State: state, SinceMS: since, Reason: writerReason}
	c.status.Store(status)
	if prior.Available != active && c.cfg.OnActive != nil {
		c.cfg.OnActive(active)
	}
}
