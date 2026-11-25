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
// younger than maxAge instead of running its own.
type StatusReader struct {
	fetch  statusFn
	maxAge time.Duration
	now    func() time.Time

	mu     sync.Mutex
	latest map[string]statusRead
}

type statusRead struct {
	out string
	at  time.Time
}

// The slack covers a sample that runs late; past it the sampler is presumed
// stopped (diagnostic mode, or a pool it does not watch) and /pools reads itself.
const statusReuseSlack = 5 * time.Second

func NewStatusReader() *StatusReader {
	return &StatusReader{
		fetch:  zpoolStatus,
		maxAge: defaultPollInterval + statusReuseSlack,
		now:    time.Now,
		latest: map[string]statusRead{},
	}
}

func (r *StatusReader) refresh(pool string) (string, error) {
	// Stamped at the start: a slow read describes the pool as it was then.
	started := r.now()
	out, err := r.fetch(pool)
	r.mu.Lock()
	defer r.mu.Unlock()
	superseded := r.latest[pool].at.After(started)
	if err != nil {
		// A failed read must not leave the last good one standing in for it.
		if !superseded {
			delete(r.latest, pool)
		}
		return "", err
	}
	if superseded {
		return out, nil
	}
	r.latest[pool] = statusRead{out: out, at: started}
	return out, nil
}

func (r *StatusReader) recent(pool string) (string, error) {
	r.mu.Lock()
	read, ok := r.latest[pool]
	r.mu.Unlock()
	if ok && r.now().Sub(read.at) <= r.maxAge {
		return read.out, nil
	}
	return r.refresh(pool)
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
