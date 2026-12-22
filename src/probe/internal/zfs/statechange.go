package zfs

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

const stateChangeClass = "resource.fs.zfs.statechange"

// Vars so tests can shorten them. settle gathers one burst (an offline posts
// several events) into one read; minGap bounds a flapping member to one
// `zpool status` per pool per gap however many events it posts.
var (
	stateChangeSettle = time.Second
	stateChangeMinGap = 5 * time.Second
)

// StatusKicker re-reads `zpool status` as soon as the zevent follower sees a
// vdev change state, so /pools serves the new state without waiting for the
// sampler's next tick (#339). The read stays the source of truth: the event
// only says when to look.
type StatusKicker struct {
	refresh statusFn
	poolsFn func() []string
	log     *slog.Logger

	mu      sync.Mutex
	pending map[string]bool
	all     bool
	wake    chan struct{}
}

func NewStatusKicker(reader *StatusReader, poolsFn func() []string, log *slog.Logger) *StatusKicker {
	return &StatusKicker{
		refresh: reader.refresh,
		poolsFn: poolsFn,
		log:     log,
		pending: map[string]bool{},
		wake:    make(chan struct{}, 1),
	}
}

func (k *StatusKicker) Name() string { return "zfs-statechange" }

// Kick asks for a re-read of pool, or of every watched pool when the event
// named none. It never blocks the follower.
func (k *StatusKicker) Kick(pool string) {
	k.mu.Lock()
	if pool == "" {
		k.all = true
	} else {
		k.pending[pool] = true
	}
	k.mu.Unlock()
	select {
	case k.wake <- struct{}{}:
	default:
	}
}

func (k *StatusKicker) Run(ctx context.Context) error {
	var last time.Time
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-k.wake:
		}
		wait := max(stateChangeSettle, time.Until(last.Add(stateChangeMinGap)))
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		pools := k.take()
		if len(pools) == 0 {
			// A wake left over from a drained burst: re-arming the floor here
			// would hold the next real kick for a gap nothing was read in.
			continue
		}
		last = time.Now()
		var reads sync.WaitGroup
		for _, pool := range pools {
			reads.Go(func() { k.refreshPool(pool) })
		}
		reads.Wait()
	}
}

func (k *StatusKicker) refreshPool(pool string) {
	if _, err := k.refresh(pool); err != nil {
		k.log.Warn("zpool status re-read after a vdev state change failed; the sampler's next tick will retry",
			"pool", pool, "err", err)
		return
	}
	k.log.Debug("zpool status re-read after a vdev state change", "pool", pool)
}

// take drains the pending set, keeping only pools still watched: an event for a
// pool outside the allowlist must not cost a host command.
func (k *StatusKicker) take() []string {
	k.mu.Lock()
	pending, all := k.pending, k.all
	k.pending, k.all = map[string]bool{}, false
	k.mu.Unlock()
	var pools []string
	for _, pool := range k.poolsFn() {
		if all || pending[pool] {
			pools = append(pools, pool)
		}
	}
	return pools
}

// OnStateChange registers fn for every statechange the follower records. Set
// before Run.
func (s *ZeventSensor) OnStateChange(fn func(pool string)) { s.onStateChange = fn }
