package zfs

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

const defaultPollInterval = 15 * time.Second

// Sensor periodically samples ZFS maintenance activity per pool into an
// ActivityStore, satisfying the probe's sensor contract (Name + Run).
type Sensor struct {
	store    *ActivityStore
	poolsFn  func() []string
	statusFn statusFn
	interval time.Duration
	log      *slog.Logger
}

// NewSensor wires a sensor to the store. poolsFn lists the pool names to watch;
// each sample refreshes reader, which /pools then reuses.
func NewSensor(store *ActivityStore, reader *StatusReader, poolsFn func() []string, log *slog.Logger) *Sensor {
	return &Sensor{
		store:    store,
		poolsFn:  poolsFn,
		statusFn: reader.refresh,
		interval: defaultPollInterval,
		log:      log,
	}
}

func (s *Sensor) Name() string { return "zfs" }

// Run samples immediately, then on each tick, until ctx is cancelled.
func (s *Sensor) Run(ctx context.Context) error {
	ticker := time.NewTicker(s.interval)
	defer ticker.Stop()
	s.sample()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			s.sample()
		}
	}
}

func (s *Sensor) sample() {
	now := time.Now()
	var reads sync.WaitGroup
	for _, pool := range s.poolsFn() {
		reads.Go(func() { s.samplePool(pool, now) })
	}
	reads.Wait()
}

func (s *Sensor) samplePool(pool string, now time.Time) {
	out, err := s.statusFn(pool)
	if err != nil {
		s.log.Warn("zpool status failed; scrub/resilver/trim detection unavailable for this pool",
			"pool", pool, "err", err)
		return
	}
	for _, kind := range parseScanState(out) {
		s.store.Add(Activity{Pool: pool, Kind: kind, At: now})
		s.log.Debug("zfs activity sampled", "pool", pool, "kind", kind)
	}
}
