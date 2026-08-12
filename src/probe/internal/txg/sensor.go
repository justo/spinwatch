package txg

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"time"
)

// defaultPollInterval is shorter than the zfs maintenance sensor's: txgs commit
// every few seconds (zfs_txg_timeout defaults to 5s), and the kstat ring only
// holds a bounded history, so we sample often enough not to miss committed txgs
// between polls.
const defaultPollInterval = 5 * time.Second

// readFn returns the raw contents of a pool's txgs kstat. Injectable so the
// sensor can be tested without a live pool.
type readFn func(pool string) (string, error)

// Sensor periodically reads each pool's txgs kstat and records newly-committed
// txgs that flushed dirty data into a Store, stamped with wall-clock time. It
// satisfies the probe's sensor contract (Name + Run), so registering it is one
// line in main alongside the fanotify and zfs sensors.
type Sensor struct {
	store    *Store
	poolsFn  func() []string
	readFn   readFn
	interval time.Duration
	log      *slog.Logger

	// lastTxg tracks the highest committed txg already recorded per pool, so a
	// txg that lingers in the kstat ring across several polls is recorded once.
	lastTxg map[string]uint64
}

// NewSensor wires a sensor to the store. poolsFn lists the pool names to watch.
func NewSensor(store *Store, poolsFn func() []string, log *slog.Logger) *Sensor {
	return &Sensor{
		store:    store,
		poolsFn:  poolsFn,
		readFn:   readTxgs,
		interval: defaultPollInterval,
		log:      log,
		lastTxg:  map[string]uint64{},
	}
}

// Name identifies the sensor in logs.
func (s *Sensor) Name() string { return "txg" }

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
		data, err := s.readFn(pool)
		if err != nil {
			s.log.Debug("txgs read failed", "pool", pool, "err", err)
			continue
		}
		for _, r := range parseTxgs(data) {
			if r.State != committed || r.Ndirty == 0 {
				continue // only committed txgs that flushed dirty data are causes
			}
			if r.Txg <= s.lastTxg[pool] {
				continue // already recorded on an earlier poll
			}
			s.lastTxg[pool] = r.Txg
			s.store.Add(Sample{
				Pool:     pool,
				Txg:      r.Txg,
				Ndirty:   r.Ndirty,
				Nwritten: r.Nwritten,
				At:       now,
			})
			s.log.Debug("txg sync sampled", "pool", pool, "txg", r.Txg, "ndirty", r.Ndirty)
		}
	}
}

// readTxgs reads /proc/spl/kstat/zfs/<pool>/txgs. This is an SPL kstat exposed
// by the kernel module — a plain file read, not a host binary, so it needs no
// hostcmd entry. It is visible in any mount namespace that shares the host
// kernel (the probe runs with pid:host and the host /proc).
func readTxgs(pool string) (string, error) {
	path := fmt.Sprintf("/proc/spl/kstat/zfs/%s/txgs", pool)
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return string(b), nil
}
