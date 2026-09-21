// Package discovery owns the pool topology the probe monitors and keeps it
// current, from middleware's disk table rather than a startup blkid run (#231).
// See the `internal/discovery/` row in src/probe/CLAUDE.md.
package discovery

import (
	"context"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/platform"
)

// DefaultInterval is a compromise: disk.query with `extra.pools` walks every
// pool's topology, and the window it closes is a drive replacement, measured in
// minutes at best.
const DefaultInterval = 60 * time.Second

// initialRetry is the backoff floor until the first success. `Call` returns
// ErrUnreachable immediately while the transport is still connecting, so a cold
// start would otherwise fail at t=0 and sit out the whole interval with nothing
// to monitor — long enough for the probe to boot into diagnostic mode.
const initialRetry = time.Second

// Layout is one snapshot. Every map is published read-only — refresh replaces
// them wholesale rather than mutating what a reader may be holding.
type Layout struct {
	Pools    map[string]string // /dev/sda → pool name
	Aliases  map[string]string // /dev/disk/by-partuuid/… → whole disk (#287)
	Datasets map[string]string // mountpoint → dataset
	Names    []string
}

// Status is what /info reports. A stale layout is still served: middlewared
// restarts on every system update, and blanking discovery for it would drop
// every drive the app knows (#231).
type Status struct {
	LastRefresh time.Time `json:"last_refresh,omitempty"`
	Stale       bool      `json:"stale"`
	Error       string    `json:"error,omitempty"`
}

type Source struct {
	mu     sync.RWMutex
	layout Layout
	status Status

	disks     func(context.Context) ([]platform.Disk, error)
	aliases   func() (map[string]string, error)
	datasets  func(map[string]string) map[string]string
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
	Datasets  func(map[string]string) map[string]string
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
	if opts.Datasets == nil {
		opts.Datasets = drives.DiscoverDatasets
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
		datasets:  opts.Datasets,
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

func (s *Source) Datasets() map[string]string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.layout.Datasets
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
	if err != nil {
		s.mu.Lock()
		s.status.Stale = true
		s.status.Error = err.Error()
		s.mu.Unlock()
		return err
	}

	pools := platform.PoolsByDevice(disks)
	drives.ResolveAllowlistPools(pools, s.allowlist)
	changed := !maps.Equal(pools, s.Pools())

	layout := Layout{Pools: pools, Names: drives.PoolNames(pools)}
	if aliases, err := s.aliases(); err == nil {
		layout.Aliases = aliases
	} else {
		layout.Aliases = s.Aliases()
		s.log.Debug("partuuid aliases unavailable — keeping the previous snapshot", "err", err)
	}
	// `zfs mount -j` is cheap but not free, and datasets cannot move without
	// the pool set moving with them.
	if changed || s.Datasets() == nil {
		layout.Datasets = s.datasets(pools)
	} else {
		layout.Datasets = s.Datasets()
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

// Run refreshes until ctx is cancelled, backing off from initialRetry to the
// steady interval so a probe that starts before middlewared answers is not left
// without a topology for a whole tick.
func (s *Source) Run(ctx context.Context) error {
	delay := s.retry
	for {
		if err := s.Refresh(ctx); err != nil {
			s.log.Debug("pool discovery refresh failed — serving the last known layout", "err", err)
			delay = min(delay*2, s.interval)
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

func (s *Source) Name() string { return "discovery" }

// WaitForFirst blocks until one refresh has succeeded. On a healthy system this
// keeps startup ordering as it was before discovery became live; on an
// unconfigured one it bounds how long the probe waits to say so.
func (s *Source) WaitForFirst(ctx context.Context, timeout time.Duration) bool {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	select {
	case <-s.first:
		return true
	case <-ctx.Done():
		return false
	}
}

// MemberDevices is the monitored set as /info reports it.
func (s *Source) MemberDevices() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return slices.Sorted(maps.Keys(s.layout.Pools))
}
