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

// Capture states. Starting covers waiting for pool discovery and the attach;
// unavailable lasts until a retry succeeds, or until the probe restarts when capture cannot run here.
const (
	StateStarting    = "starting"
	StateActive      = "active"
	StateUnavailable = "unavailable"
)

// Capture that lasts retryMax restarts the backoff, so even a repeating failure reattaches about once per retryMax.
const (
	retryMin = 5 * time.Second
	retryMax = 5 * time.Minute
)

type Status struct {
	State string `json:"state"`
	// SinceMS marks a state change or a reset of the active feed's wall clock.
	SinceMS      int64            `json:"since_ms"`
	Generation   string           `json:"generation,omitempty"`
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
	PreflightFailed bool
	// Topology lists imported pools and whether discovery is current.
	Topology   func() (pools map[string]Rotation, current bool)
	Attributor InstanceAttributor
	Log        *slog.Logger
}

type Collector struct {
	cfg         Config
	feed        *feedBuffer
	health      *healthRing
	status      atomic.Pointer[Status]
	excluded    atomic.Pointer[map[string]bool]
	wantWriters atomic.Bool
	processes   processCache

	// Carried between capture runs, and used only by Run's goroutine.
	attached  bool
	lastDrain time.Time
	lostFrom  int64 // first millisecond lost since a run stopped, 0 once a later drain has recorded the gap
	retryIn   time.Duration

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
		retryIn: retryMin,
	}
	state, reason, writers := StateUnavailable, "probe preflight failed", ebpf.WriterUnsupported
	if !cfg.PreflightFailed {
		state, reason, writers = StateStarting, "eBPF waiting for monitored pool discovery", ebpf.WriterOff
		c.feed = newFeed(feedCapacity, time.Now())
		c.health = newHealthRing(healthCapacity, time.Now())
	}
	c.status.Store(&Status{
		State: state, SinceMS: c.now().UnixMilli(), Reason: reason,
		Enhanced: EnhancedTracing{State: writers, SinceMS: c.now().UnixMilli(), Reason: reason},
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
	return c.feed.drain(since, c.now().Add(-feedAge).UnixMilli(), c.exclusions())
}

func (c *Collector) Run(ctx context.Context) {
	if c.feed == nil {
		return
	}
	ticker := time.NewTicker(c.interval)
	defer ticker.Stop()
	for {
		if _, current := c.cfg.Topology(); current && c.excluded.Load() != nil && ctx.Err() == nil {
			if !c.run(ctx, ticker.C) || ctx.Err() != nil {
				return
			}
			c.cfg.Log.Info("eBPF capture will be retried", "in", c.retryIn)
			select {
			case <-time.After(c.retryIn):
			case <-ctx.Done():
				return
			}
			c.retryIn = min(2*c.retryIn, retryMax)
			ticker.Reset(c.interval) // drops the tick held during the wait, which would drain twice at once
			continue
		}
		select {
		case <-ticker.C:
		case <-ctx.Done():
			return
		}
	}
}

// run captures until ctx ends or capture fails, and reports whether that failure is worth retrying.
func (c *Collector) run(ctx context.Context, ticks <-chan time.Time) (retry bool) {
	kernel, err := c.open(ebpf.Config{Log: c.cfg.Log})
	if err != nil {
		report := ebpf.Report{Verdict: ebpf.VerdictFailed, Reason: err.Error()}
		var openErr *ebpf.OpenError
		if errors.As(err, &openErr) {
			report = openErr.Report
		}
		// This kernel has run the same programs before, so a failed reattach is not an incompatibility.
		retry = c.attached
		c.publish(report, "", failureReason(report.Reason, retry), time.Time{})
		return retry
	}
	c.attached = true

	var devCheck ebpf.DevCheck
	devResult := ebpf.CheckPending
	var installed filters
	var appliedExclusions map[string]bool
	var started, lastTopology time.Time
	var through int64
	reason := "probe shutting down"
	defer func() {
		if err := kernel.Close(); err != nil {
			c.cfg.Log.Warn("eBPF capture close failed", "err", err)
		}
		if !started.IsZero() {
			now := c.now()
			if c.lostFrom == 0 {
				c.lostFrom = max(started.UnixMilli(), through+1)
			}
			c.feed.record(nil, started.UnixMilli()+1, through, now.Add(-feedAge).UnixMilli(),
				[]Gap{{FromMS: c.lostFrom, ToMS: max(c.lostFrom, now.UnixMilli())}}, 0, false)
			c.feed.settleWriters(0)
		}
		// PIDs and cgroup ids can be reused while no exec is seen.
		c.processes = processCache{attributor: c.cfg.Attributor}
		c.publish(kernel.Report(), devResult, failureReason(reason, retry), time.Time{})
		if ctx.Err() == nil {
			c.cfg.Log.Warn("eBPF capture stopped", "reason", reason)
		}
	}()

	stale := false
	var unknownPools map[string]bool
	requested, stopFailed := false, false
	var writersActive bool
	for ctx.Err() == nil {
		sampledAt := c.now()
		hdd, current := c.cfg.Topology()
		if !current && started.IsZero() {
			select {
			case <-ctx.Done():
				return false
			case <-ticks:
				continue
			}
		}
		var gaps []Gap
		var devs map[ebpf.Dev]bool
		reset := false
		inactivePools := appliedExclusions
		var filterChangedAt int64
		if current {
			excluded := c.exclusions()
			if !maps.Equal(excluded, appliedExclusions) {
				// The transition drain spans both filter sets. Leave the changed pools
				// uncovered for it, without reporting loss on their unaffected peers.
				inactivePools = make(map[string]bool, len(excluded)+len(appliedExclusions))
				maps.Copy(inactivePools, appliedExclusions)
				maps.Copy(inactivePools, excluded)
			}
			desired, observed, unknown, err := c.topology(hdd, excluded)
			if err != nil {
				reason = err.Error()
				return true
			}
			devs = observed
			if started.IsZero() || !installed.equal(desired) {
				if err := installFilters(kernel, desired); err != nil {
					reason = err.Error()
					return true
				}
				now := c.now()
				filterChangedAt = now.UnixMilli()
				if started.IsZero() {
					started = now
					if c.lastDrain.IsZero() {
						c.lastDrain = now
					}
					if c.lostFrom != 0 {
						gaps = append(gaps, Gap{FromMS: c.lostFrom, ToMS: now.UnixMilli()})
					}
				} else {
					changed := installed.without(inactivePools).lossesUntil(desired.without(inactivePools), observed)
					for _, gap := range changed {
						gap.FromMS, gap.ToMS = lastTopology.UnixMilli(), now.UnixMilli()
						gaps = append(gaps, gap)
					}
					c.cfg.Log.Debug("eBPF filters changed", "pools", len(desired.pools), "datasets", len(desired.datasets),
						"previous_datasets", len(installed.datasets), "gaps", len(changed))
				}
				installed = desired
			}
			appliedExclusions = excluded
			if !lastTopology.IsZero() {
				gap := Gap{FromMS: lastTopology.UnixMilli(), ToMS: sampledAt.UnixMilli()}
				if stale {
					gaps = append(gaps, gap)
				}
				// Unknown at either end of the interval. The other pools are still covered.
				for pool := range unionOf(unknownPools, unknown) {
					gap.Pool = pool
					gaps = append(gaps, gap)
				}
			}
			unknownPools = unknown
			lastTopology = sampledAt
		}

		// Only Off is repeated: a failed On may be TxgCheck refusing this kernel.
		if target := c.wantWriters.Load(); target != requested || stopFailed {
			kernel.SetTxgWriters(target)
			requested = target
		}
		drainStart := c.now()
		snapshot := kernel.Drain()
		report := kernel.Report()
		stopFailed = !requested && report.WriterState == ebpf.WriterFailed
		summary := summarize(snapshot, report.WriterState, c.now().Sub(drainStart))
		if err := mandatoryFailure(snapshot); err != nil {
			summary.Feed = c.feed.backlog()
			c.health.add(summary)
			reason = err.Error()
			return true
		}
		if len(devs) != 0 {
			devResult = devCheck.Observe(snapshot, devs)
		}
		if ok, why := ebpf.UseEBPF(report, devResult); !ok {
			summary.Feed = c.feed.backlog()
			c.health.add(summary)
			reason = why
			return false
		}

		if clockChanged(c.lastDrain, snapshot.At) {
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
		c.lastDrain = snapshot.At
		if snapshot.At.Sub(started) >= retryMax {
			c.retryIn = retryMin
		}
		stale = !current
		limit := sampledAt
		if !current {
			limit = snapshot.At
		}
		previousThrough := through
		through = max(through, commonThrough(snapshot, limit))
		gaps, dropped := snapshotLoss(snapshot, gaps, max(started.UnixMilli(), previousThrough+1))
		writerFrom := max(started.UnixMilli()+1, previousThrough+1)
		if inactiveThrough := max(through, filterChangedAt); writerFrom <= inactiveThrough {
			for pool := range inactivePools {
				gaps = append(gaps, Gap{FromMS: writerFrom, ToMS: inactiveThrough, Pool: pool, Reason: "inactive"})
			}
		}
		active := report.WriterState == ebpf.WriterOn
		if writerFrom <= through && (!writersActive || !active || reset) {
			gaps = append(gaps, Gap{FromMS: writerFrom, ToMS: through, Stream: ebpf.StreamTxgWriters, Reason: "inactive"})
		}
		writersActive = active
		rows := c.processes.rows(snapshot)
		excluded := c.exclusions()
		rows = slices.DeleteFunc(rows, func(row Row) bool { return excluded[row.Pool] })
		if reset {
			rows = nil
		}
		c.feed.record(rows, started.UnixMilli()+1, through, snapshot.At.Add(-feedAge).UnixMilli(), gaps, dropped, reset)
		c.lostFrom = 0
		var settled int64
		if active && !reset && !snapshot.WritersSettled.IsZero() {
			settled = snapshot.WritersSettled.UnixMilli() - 1 // a sync in the same millisecond may be later
		}
		c.feed.settleWriters(settled)
		summary.Writers.SettledMS = settled
		summary.Feed = c.feed.backlog()
		c.health.add(summary)
		c.publish(report, devResult, "", started)
		select {
		case <-ctx.Done():
			return false
		case <-ticks:
		}
	}
	return false
}

func failureReason(reason string, retry bool) string {
	if retry {
		return reason + "; retrying"
	}
	return reason
}

func (c *Collector) topology(hdd map[string]Rotation, excluded map[string]bool) (filters, map[ebpf.Dev]bool, map[string]bool, error) {
	mounts, err := c.readMounts()
	if err != nil {
		return filters{}, nil, nil, fmt.Errorf("read host mountinfo: %w", err)
	}
	return watchedMounts(mounts, hdd, excluded)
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
	wall, elapsed := time.Duration(after.UnixNano()-before.UnixNano()), after.Sub(before)
	// NTP can slew the wall clock by 500 ppm, which adds up over a retry wait.
	return (wall-elapsed).Abs() > 5*time.Millisecond+elapsed.Abs()/2000 || wall < 0
}

func (c *Collector) publish(report ebpf.Report, dev ebpf.CheckResult, reason string, started time.Time) {
	active := !started.IsZero()
	state := StateUnavailable
	if active {
		state = StateActive
		reason = report.Reason
	}
	status := &Status{State: state, Reason: reason, Verdict: report.Verdict, DevCheck: dev}
	status.hooks = hookHealth(ebpf.Report{})
	if active {
		status.hooks = hookHealth(report)
	}
	for _, hook := range report.Missing {
		status.MissingHooks = append(status.MissingHooks, hook.String())
	}
	prior := c.status.Load()
	status.SinceMS = prior.SinceMS
	if active {
		status.SinceMS = started.UnixMilli()
		c.feed.mu.RLock()
		status.Generation = c.feed.generation
		c.feed.mu.RUnlock()
	} else if state != prior.State {
		status.SinceMS = c.now().UnixMilli()
	}
	writers, writerReason := ebpf.WriterUnsupported, reason
	if active {
		writers, writerReason = report.WriterState, report.WriterReason
		if writers == "" {
			writers = ebpf.WriterOff
		}
	}
	since := prior.Enhanced.SinceMS
	if writers != prior.Enhanced.State || (active && status.SinceMS != prior.SinceMS) {
		since = c.now().UnixMilli()
	}
	status.Enhanced = EnhancedTracing{State: writers, SinceMS: since, Reason: writerReason}
	c.status.Store(status)
}
