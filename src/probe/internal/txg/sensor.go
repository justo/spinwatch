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
//
// UNVALIDATED(#284): whether the ring really outlives one poll under real write
// load is untested. Missed txgs leave a wake with no cause, never an error.
const defaultPollInterval = 5 * time.Second

// maxCoverageGap bounds how late a covered txg's sample can be stamped after
// its commit, keeping it inside the window core reads around the sync.
const maxCoverageGap = time.Minute

// readFn returns the raw contents of a pool's txgs kstat. Injectable so the
// sensor can be tested without a live pool.
type readFn func(pool string) (string, error)

// Sensor periodically reads each pool's txgs kstat and records newly-committed
// txgs that wrote to disk into a Store, stamped with wall-clock time. It
// satisfies the probe's sensor contract (Name + Run).
type Sensor struct {
	store    *Store
	poolsFn  func() []string
	readFn   readFn
	interval time.Duration
	log      *slog.Logger

	// lastTxg tracks the highest committed txg already recorded per pool, so a
	// txg that lingers in the kstat ring across several polls is recorded once.
	lastTxg map[string]uint64
	// Pools on the first non-empty list, whose rings predate the probe. A pool
	// listed later was imported since, so its ring is new.
	atStart map[string]bool
	// lastRead is each pool's last successful kstat read, for coverage.
	lastRead map[string]time.Time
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
		lastRead: map[string]time.Time{},
	}
}

func (s *Sensor) Name() string { return "txg" }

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
	pools := s.poolsFn()
	if s.atStart == nil && len(pools) > 0 {
		s.atStart = map[string]bool{}
		for _, pool := range pools {
			s.atStart[pool] = true
		}
	}
	for _, pool := range pools {
		data, err := s.readFn(pool)
		if err != nil {
			s.log.Debug("txgs read failed", "pool", pool, "err", err)
			continue
		}
		rows := parseTxgs(data)
		newest := newestCommitted(rows)
		last, seen := s.lastTxg[pool]
		if seen && newest > 0 && newest < last {
			// The pool's txgs went backwards (recreated under the same name): treat this ring as new.
			last = newest
			s.lastTxg[pool] = newest
		}
		if !seen && s.atStart[pool] {
			// The ring holds ~100 historic txgs; stamping them `now` would draw a fake flush after every restart.
			s.lastTxg[pool] = newest
			s.cover(pool, rows, newest, now)
			continue
		}
		for _, row := range rows {
			// Not ndirty: a sync task (snapshot, zfs set, destroy) writes with ndirty 0,
			// and an idle txg writes nothing (#542).
			if row.State != committed || row.Nwritten == 0 {
				continue
			}
			if row.Txg <= last {
				continue // already recorded on an earlier poll
			}
			s.lastTxg[pool] = row.Txg
			s.store.Add(Sample{
				Pool:     pool,
				Txg:      row.Txg,
				Ndirty:   row.Ndirty,
				Nwritten: row.Nwritten,
				At:       now,
			})
			s.log.Debug("txg sync sampled", "pool", pool, "txg", row.Txg, "ndirty", row.Ndirty, "nwritten", row.Nwritten)
		}
		s.cover(pool, rows, newest, now)
	}
}

// cover runs after the read's samples are stored, so covered txgs are never
// served without theirs. Coverage only extends across consecutive, recent
// reads whose rings overlap; anything else restarts it empty.
func (s *Sensor) cover(pool string, rows []txgRow, newest uint64, now time.Time) {
	if newest == 0 {
		return
	}
	prev, read := s.lastRead[pool]
	s.lastRead[pool] = now
	through := s.store.Coverage(pool).ThroughTxg
	contiguous := read && now.Sub(prev) <= maxCoverageGap && oldestTxg(rows) <= through+1 && newest >= through
	s.store.Cover(pool, newest, contiguous)
}

func oldestTxg(rows []txgRow) uint64 {
	oldest := rows[0].Txg
	for _, row := range rows[1:] {
		oldest = min(oldest, row.Txg)
	}
	return oldest
}

func newestCommitted(rows []txgRow) uint64 {
	var newest uint64
	for _, row := range rows {
		if row.State == committed && row.Txg > newest {
			newest = row.Txg
		}
	}
	return newest
}

// readTxgs needs no hostcmd entry: an SPL kstat is a plain file read rather
// than a host binary, visible in any mount namespace sharing the host kernel.
func readTxgs(pool string) (string, error) {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/spl/kstat/zfs/%s/txgs", pool))
	if err != nil {
		return "", err
	}
	return string(raw), nil
}
