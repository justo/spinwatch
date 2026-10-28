// Package discovery owns the pool topology the probe monitors and keeps it
// current, from middleware's disk table (#231).
// See the `internal/discovery/` row in src/probe/CLAUDE.md.
package discovery

import (
	"context"
	"log/slog"
	"maps"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/platform"
)

// UNVALIDATED(#284): picked, not measured. If `extra.pools` is costly on a full
// array this is per-minute load on middlewared; if it touches a drive, no drive
// stays parked for longer than this, with nothing attributed.
const DefaultInterval = 60 * time.Second

// Until the first success the backoff runs from initialRetry to
// pendingRetryMax, not the interval: the key usually arrives from core seconds
// after startup, and a failed Call costs nothing while there is no connection.
const (
	initialRetry    = time.Second
	pendingRetryMax = 5 * time.Second
)

// Layout is one snapshot. Every map is published read-only — refresh replaces
// them wholesale rather than mutating what a reader may be holding.
type Layout struct {
	Pools   map[string]string // /dev/sda → pool name
	Aliases map[string]string // /dev/disk/by-partuuid/… → whole disk (#287)
	// /dev/sda → configured HDD Standby. Kernel names only: an allowlist entry
	// under /dev/disk/ gets no setting rather than a second resolver.
	HDDStandby   map[string]string
	AdvPowerMgmt map[string]string // /dev/sda → configured APM level (#20)
	// /dev/sda → disk.query's model and serial, keyed by kernel name (#356).
	Identity map[string]platform.DiskIdentity
	Names    []string
}

// Status is what /info reports. A stale layout is still served: middlewared
// restarts on every system update, and blanking discovery for it would drop
// every drive the app knows (#231).
type Status struct {
	LastRefresh time.Time `json:"last_refresh,omitzero"`
	Stale       bool      `json:"stale"`
	Error       string    `json:"error,omitempty"`
}

type Source struct {
	mu     sync.RWMutex
	layout Layout
	status Status

	disks     func(context.Context) ([]platform.Disk, error)
	aliases   func() (map[string]string, error)
	allowlist []string
	onChange  func()
	interval  time.Duration
	retry     time.Duration
	log       *slog.Logger

	first chan struct{}
	once  sync.Once
}

type Options struct {
	Disks     func(context.Context) ([]platform.Disk, error)
	Aliases   func() (map[string]string, error)
	Allowlist []string
	// OnChange fires after the monitored device set changes, so watch paths
	// derived from it can be re-derived without waiting for a mount event.
	OnChange func()
	Interval time.Duration
	// InitialRetry is the backoff floor before the first success; tests set it
	// short so they do not wait out a real one.
	InitialRetry time.Duration
	Log          *slog.Logger
}

func New(opts Options) *Source {
	if opts.Aliases == nil {
		opts.Aliases = drives.AliasesByPartUUID
	}
	if opts.Interval <= 0 {
		opts.Interval = DefaultInterval
	}
	if opts.InitialRetry <= 0 {
		opts.InitialRetry = initialRetry
	}
	return &Source{
		disks:     opts.Disks,
		aliases:   opts.Aliases,
		allowlist: opts.Allowlist,
		onChange:  opts.OnChange,
		interval:  opts.Interval,
		retry:     opts.InitialRetry,
		log:       opts.Log,
		first:     make(chan struct{}),
	}
}

func (s *Source) Pools() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.layout.Pools
}

func (s *Source) Aliases() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.layout.Aliases
}

func (s *Source) HDDStandby() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.layout.HDDStandby
}

func (s *Source) AdvPowerMgmt() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.layout.AdvPowerMgmt
}

func (s *Source) Identity() map[string]platform.DiskIdentity {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.layout.Identity
}

func (s *Source) Names() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.layout.Names
}

func (s *Source) Status() Status {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.status
}

// Refresh replaces the layout from one disk.query. A failure keeps the last
// good layout and marks it stale, which is the difference between "middlewared
// is restarting" and "this NAS has no drives".
func (s *Source) Refresh(ctx context.Context) error {
	disks, err := s.disks(ctx)
	var pools map[string]string
	if err == nil {
		pools, err = platform.PoolsByDevice(disks)
	}
	if err != nil {
		s.mu.Lock()
		s.status.Stale = true
		s.status.Error = err.Error()
		s.mu.Unlock()
		return err
	}

	drives.ResolveAllowlistPools(pools, s.allowlist)
	changed := !maps.Equal(pools, s.Pools())

	layout := Layout{
		Pools:        pools,
		HDDStandby:   platform.HDDStandbyByDevice(disks),
		AdvPowerMgmt: platform.AdvPowerMgmtByDevice(disks),
		Identity:     platform.IdentityByDevice(disks),
		Names:        drives.PoolNames(pools),
	}
	if aliases, err := s.aliases(); err == nil {
		layout.Aliases = withAliases(s.Aliases(), aliases)
	} else {
		layout.Aliases = s.Aliases()
		s.log.Debug("partuuid aliases unavailable — keeping the previous snapshot", "err", err)
	}
	s.mu.Lock()
	s.layout = layout
	s.status = Status{LastRefresh: time.Now(), Stale: false}
	s.mu.Unlock()
	s.once.Do(func() { close(s.first) })

	if changed {
		s.log.Info("pool topology changed", "pools", layout.Names, "member_devices", len(pools))
		if s.onChange != nil {
			s.onChange()
		}
	}
	return nil
}

// withAliases adds fresh to known rather than replacing it. A departed member's
// link is gone from the fresh snapshot, and its departure is exactly when zpool
// names it by partuuid (#287) — so an alias outlives its link, and fresh wins.
func withAliases(known, fresh map[string]string) map[string]string {
	merged := make(map[string]string, len(known)+len(fresh))
	maps.Copy(merged, known)
	maps.Copy(merged, fresh)
	return merged
}

// Run refreshes until ctx is cancelled, backing off from initialRetry so a
// probe that starts before middlewared answers is not left without a topology
// for a whole tick.
func (s *Source) Run(ctx context.Context) error {
	delay := s.retry
	for {
		if err := s.Refresh(ctx); err != nil {
			s.log.Debug("pool discovery refresh failed — serving the last known layout", "err", err)
			delay = min(delay*2, s.retryCeiling())
		} else {
			delay = s.interval
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(delay):
		}
	}
}

func (s *Source) retryCeiling() time.Duration {
	select {
	case <-s.first:
		return s.interval
	default:
		return min(pendingRetryMax, s.interval)
	}
}

func (s *Source) Name() string { return "discovery" }

// Discovered is closed once a refresh has succeeded. Before that the layout is
// unknown rather than empty, and callers must not report it as either.
func (s *Source) Discovered() <-chan struct{} { return s.first }
