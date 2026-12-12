package zfs

import (
	"context"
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
// younger than maxAge instead of running its own.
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
	started time.Time
	done    chan struct{}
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

func (r *StatusReader) refresh(pool string) (string, error) {
	return r.read(context.Background(), pool, r.now(), false)
}

func (r *StatusReader) read(ctx context.Context, pool string, notBefore time.Time, reuseCache bool) (string, error) {
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		r.mu.Lock()
		if read, ok := r.latest[pool]; reuseCache && ok && !read.at.Before(notBefore) {
			r.mu.Unlock()
			return read.out, nil
		}
		flight := r.flights[pool]
		if flight == nil {
			// Stamp at the start, before a state change could overtake the read.
			flight = &statusFlight{started: r.now(), done: make(chan struct{})}
			r.flights[pool] = flight
			go r.fetchStatus(pool, flight)
		}
		r.mu.Unlock()
		select {
		case <-flight.done:
			if !flight.started.Before(notBefore) {
				return flight.out, flight.err
			}
			reuseCache = true
		case <-ctx.Done():
			return "", ctx.Err()
		}
	}
}

func (r *StatusReader) fetchStatus(pool string, flight *statusFlight) {
	flight.out, flight.err = r.fetch(pool)
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.flights, pool)
	if flight.err != nil {
		delete(r.latest, pool)
	} else {
		r.latest[pool] = statusRead{out: flight.out, at: flight.started}
	}
	close(flight.done)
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
	return r.PoolStatusContext(context.Background(), pool)
}

// PoolStatusContext bounds the caller's wait. The shared read uses its own deadline.
func (r *StatusReader) PoolStatusContext(ctx context.Context, pool string) (PoolStatus, error) {
	out, err := r.read(ctx, pool, r.now().Add(-r.maxAge), true)
	if err != nil {
		return PoolStatus{}, err
	}
	status, found := parsePoolStatus(pool, out)
	if !found {
		return PoolStatus{}, fmt.Errorf("no state line in zpool status output for pool %q", pool)
	}
	return status, nil
}
