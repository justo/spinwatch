package txg

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// defaultPollInterval is shorter than the zfs maintenance sensor's: txgs commit
// every few seconds (zfs_txg_timeout defaults to 5s), and the kstat ring only
// holds a bounded history, so we sample often enough not to miss committed txgs
// between polls.
//
// UNVALIDATED(#284): whether the ring really outlives one poll under real write
// load is untested. Missed txgs leave a wake with no cause, never an error.
const defaultPollInterval = 5 * time.Second

// readFn returns the raw contents of a pool's txgs kstat. Injectable so the
// sensor can be tested without a live pool.
type readFn func(pool string) (string, error)

// Sensor periodically reads each pool's txgs kstat and records newly-committed
// txgs that wrote to disk into a Store, stamped with wall-clock time. It
// satisfies the probe's sensor contract (Name + Run).
type Sensor struct {
	store     *Store
	ledger    *Ledger
	poolsFn   func() []string
	readFn    readFn
	rawToMono func() (int64, bool)
	interval  time.Duration
	log       *slog.Logger

	// lastBirth is the newest committed birth already sampled per pool. Births share one boot-wide
	// clock, so a re-imported pool's rows sort after the old pool's whatever their txg numbers.
	lastBirth map[string]uint64
	// Pools on the first non-empty list, whose rings predate the probe. A pool
	// listed later was imported since, so its ring is new.
	atStart map[string]bool
}

// NewSensor wires a sensor to the sample store and the outcome ledger. poolsFn
// lists the pool names to watch.
func NewSensor(store *Store, ledger *Ledger, poolsFn func() []string, log *slog.Logger) *Sensor {
	return &Sensor{
		store:     store,
		ledger:    ledger,
		poolsFn:   poolsFn,
		readFn:    readTxgs,
		rawToMono: rawToMono,
		interval:  defaultPollInterval,
		log:       log,
		lastBirth: map[string]uint64{},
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
	wall, mono := sampleClock()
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
		if offset, ok := s.rawToMono(); ok {
			for i := range rows {
				rows[i].BirthMS = birthMillis(wall, mono, rows[i].Birth, offset)
			}
			s.ledger.Record(pool, rows, wall, offset)
		}
		last, seen := s.lastBirth[pool]
		if !seen && s.atStart[pool] {
			// The ring holds ~100 historic txgs; stamping them `now` would draw a fake flush after every restart.
			s.lastBirth[pool] = newestBirth(rows)
			continue
		}
		for _, row := range rows {
			// Not ndirty: a sync task (snapshot, zfs set, destroy) writes with ndirty 0,
			// and an idle txg writes nothing (#542).
			if row.State != committed || !row.Complete || row.Nwritten == 0 || row.Birth <= last {
				continue
			}
			s.lastBirth[pool] = max(s.lastBirth[pool], row.Birth)
			s.store.Add(Sample{
				Pool:     pool,
				Txg:      row.Txg,
				Ndirty:   row.Ndirty,
				Nwritten: row.Nwritten,
				At:       wall,
			})
			s.log.Debug("txg sync sampled", "pool", pool, "txg", row.Txg, "ndirty", row.Ndirty, "nwritten", row.Nwritten)
		}
	}
}

func newestBirth(rows []txgRow) uint64 {
	var newest uint64
	for _, row := range rows {
		if row.State == committed && row.Complete {
			newest = max(newest, row.Birth)
		}
	}
	return newest
}

// rawToMono is how far CLOCK_MONOTONIC (bpf_ktime_get_ns) runs ahead of CLOCK_MONOTONIC_RAW, the
// clock SPL's gethrtime stamps the txgs kstat with. NTP slews only the former.
func rawToMono() (int64, bool) {
	var raw, mono unix.Timespec
	if unix.ClockGettime(unix.CLOCK_MONOTONIC_RAW, &raw) != nil || unix.ClockGettime(unix.CLOCK_MONOTONIC, &mono) != nil {
		return 0, false
	}
	return mono.Nano() - raw.Nano(), true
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

// birthMillis dates a kstat birth (CLOCK_MONOTONIC_RAW) on the wall clock through CLOCK_MONOTONIC at mono.
// UNVALIDATED(#649): Shares the sync-window clock assumption; a wrong birth lets writer coverage cross a TXG boundary.
func birthMillis(wall time.Time, mono, birth uint64, rawToMono int64) int64 {
	born := int64(birth) + rawToMono
	if birth == 0 || born <= 0 || uint64(born) > mono {
		return 0
	}
	return wall.Add(-time.Duration(int64(mono) - born)).UnixMilli()
}
