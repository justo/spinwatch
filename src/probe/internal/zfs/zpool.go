package zfs

import (
	"fmt"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// statusFn is injectable so the sensor can be tested without a live pool.
type statusFn func(pool string) (string, error)

func zpoolStatus(pool string) (string, error) {
	out, err := hostcmd.ZpoolStatus(pool)
	return string(out), err
}

// StatusReader shares one `zpool status` read per pool between the scan
// sampler, which refreshes it every tick, and /pools, which reuses a read
// younger than maxAge instead of running its own. At most one read per pool is
// in flight: on a hung pool every caller otherwise started its own, and each
// stayed stuck in the kernel (#614).
type StatusReader struct {
	fetch  statusFn
	maxAge time.Duration
	now    func() time.Time

	mu      sync.Mutex
	latest  map[string]statusRead
	flights map[string]*statusFlight
}

type statusRead struct {
	out string
	at  time.Time
}

type statusFlight struct {
	done    chan struct{}
	started time.Time
	out     string
	err     error
}

// The slack covers a sample that runs late; past it the sampler is presumed
// stopped (diagnostic mode, or a pool it does not watch) and /pools reads itself.
const statusReuseSlack = 5 * time.Second

func NewStatusReader() *StatusReader {
	return &StatusReader{
		fetch:   zpoolStatus,
		maxAge:  defaultPollInterval + statusReuseSlack,
		now:     time.Now,
		latest:  map[string]statusRead{},
		flights: map[string]*statusFlight{},
	}
}

// refresh returns a read that started no earlier than the call, so a state
// change the caller already knows of is in it.
func (r *StatusReader) refresh(pool string) (string, error) {
	return r.read(pool, r.now())
}

// read joins the read in flight when it started at or after notBefore, and
// otherwise waits for it and starts the next.
func (r *StatusReader) read(pool string, notBefore time.Time) (string, error) {
	for {
		r.mu.Lock()
		flight := r.flights[pool]
		if flight == nil {
			// Stamped at the start: a slow read describes the pool as it was then.
			flight = &statusFlight{done: make(chan struct{}), started: r.now()}
			r.flights[pool] = flight
			r.mu.Unlock()
			flight.out, flight.err = r.fetch(pool)
			r.mu.Lock()
			delete(r.flights, pool)
			if flight.err != nil {
				// A failed read must not leave the last good one standing in for it.
				delete(r.latest, pool)
			} else {
				r.latest[pool] = statusRead{out: flight.out, at: flight.started}
			}
			r.mu.Unlock()
			close(flight.done)
			return flight.out, flight.err
		}
		r.mu.Unlock()
		<-flight.done
		if !flight.started.Before(notBefore) {
			return flight.out, flight.err
		}
	}
}

func (r *StatusReader) recent(pool string) (string, error) {
	r.mu.Lock()
	read, ok := r.latest[pool]
	r.mu.Unlock()
	now := r.now()
	if ok && now.Sub(read.at) <= r.maxAge {
		return read.out, nil
	}
	return r.read(pool, now.Add(-r.maxAge))
}

// Cached returns the last successful read and when it was taken, without running zpool.
func (r *StatusReader) Cached(pool string) (PoolStatus, time.Time, bool) {
	r.mu.Lock()
	read, ok := r.latest[pool]
	r.mu.Unlock()
	if !ok {
		return PoolStatus{}, time.Time{}, false
	}
	status, ok := parsePoolStatus(pool, read.out)
	return status, read.at, ok
}

// PoolStatus returns the pool's health and vdev tree (#209), from the sampler's
// latest read when it is fresh enough.
func (r *StatusReader) PoolStatus(pool string) (PoolStatus, error) {
	out, err := r.recent(pool)
	if err != nil {
		return PoolStatus{}, err
	}
	status, found := parsePoolStatus(pool, out)
	if !found {
		return PoolStatus{}, fmt.Errorf("no state line in zpool status output for pool %q", pool)
	}
	return status, nil
}
