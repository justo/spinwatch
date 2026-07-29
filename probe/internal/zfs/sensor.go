package zfs

import (
	"context"
	"log/slog"
	"time"
)

const defaultPollInterval = 15 * time.Second

// Sensor periodically samples ZFS maintenance activity per pool into an
// ActivityStore. It satisfies the probe's sensor contract (Name + Run), so
// adding it alongside the fanotify sensor is a one-line registration in main.
type Sensor struct {
	store    *ActivityStore
	poolsFn  func() []string
	statusFn statusFn
	interval time.Duration
	log      *slog.Logger
}

// NewSensor wires a sensor to the store. poolsFn lists the pool names to watch.
func NewSensor(store *ActivityStore, poolsFn func() []string, log *slog.Logger) *Sensor {
	return &Sensor{
		store:    store,
		poolsFn:  poolsFn,
		statusFn: zpoolStatus,
		interval: defaultPollInterval,
		log:      log,
	}
}

// Name identifies the sensor in logs.
func (s *Sensor) Name() string { return "zfs" }

// Run samples immediately, then on each tick, until ctx is cancelled.
func (s *Sensor) Run(ctx context.Context) error {
	t := time.NewTicker(s.interval)
	defer t.Stop()
	s.sample()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
			s.sample()
		}
	}
}

func (s *Sensor) sample() {
	now := time.Now()
	for _, pool := range s.poolsFn() {
		out, err := s.statusFn(pool)
		if err != nil {
			// Warn, not Debug: this sensor going quiet is indistinguishable
			// from "no scrub running", so a persistently failing zpool must be
			// visible at the default log level. Identical repeats collapse via
			// logthrottle rather than flooding the sample loop.
			s.log.Warn("zpool status failed — scrub/resilver/trim detection unavailable for this pool",
				"pool", pool, "err", err)
			continue
		}
		for _, kind := range parseScanState(out) {
			s.store.Add(Activity{Pool: pool, Kind: kind, At: now})
			s.log.Debug("zfs activity sampled", "pool", pool, "kind", kind)
		}
	}
}
