package drives

import (
	"errors"
	"io"
	"log/slog"
	"sync"
	"time"
)

const (
	// epcTTL bounds how stale a cached reading can get. TrueNAS rewrites these
	// timers at boot *and* on every disk.update — a live API call, not a
	// boot-only one — so a value cached for the life of the process would have
	// #226 reporting a configured-vs-actual divergence the user already fixed.
	epcTTL = 6 * time.Hour

	// A failed read backs off instead of retrying per tick: GET /drives is the
	// poll endpoint, so a host with no openSeaChest would otherwise fork one
	// process per drive per tick forever.
	epcRetryFloor   = time.Minute
	epcRetryCeiling = 30 * time.Minute
)

// epcEntry is one drive's cache slot: the last good reading, when it goes
// stale, and when the next attempt is allowed after a failure.
type epcEntry struct {
	timers    EPCTimers
	known     bool
	expires   time.Time
	nextTry   time.Time
	backoff   time.Duration
	permanent bool
	inflight  bool
}

// EPCCache holds each drive's EPC timers, keyed by serial (stable across
// reboots, unlike a kernel device name). Reads happen in the background: the
// openSeaChest timeout is longer than the web service's whole probe-client
// budget, and GET /drives is polled every tick, so a read on the request path
// would blind the poll loop for as long as the drive took to answer.
type EPCCache struct {
	mu    sync.Mutex
	byID  map[string]*epcEntry
	log   *slog.Logger
	now   func() time.Time
	spawn func(func())
}

func NewEPCCache(log *slog.Logger) *EPCCache {
	if log == nil {
		log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &EPCCache{
		byID:  make(map[string]*epcEntry),
		log:   log,
		now:   time.Now,
		spawn: func(f func()) { go f() },
	}
}

// TimersFor answers from cache and never blocks. When the cached reading is
// missing or stale it schedules one background read — only while state reports
// the drive already spinning (#238), so it is never the reason a standby drive
// wakes. A stale reading keeps being served while its refresh runs: last
// known beats nothing.
func (c *EPCCache) TimersFor(device, serial, state string, read EPCTimersFn) (EPCTimers, bool) {
	if serial == "" || read == nil {
		return EPCTimers{}, false
	}

	c.mu.Lock()
	entry := c.entry(serial)
	now := c.now()
	stale := !entry.known || !now.Before(entry.expires)
	start := stale && !entry.inflight && !entry.permanent && !now.Before(entry.nextTry) && isSpinning(state)
	if start {
		entry.inflight = true
	}
	timers, known := entry.timers, entry.known
	c.mu.Unlock()

	if start {
		c.spawn(func() { c.refresh(device, serial, read) })
	}
	return timers, known
}

func (c *EPCCache) refresh(device, serial string, read EPCTimersFn) {
	timers, err := read(device)

	c.mu.Lock()
	defer c.mu.Unlock()
	entry := c.entry(serial)
	entry.inflight = false

	if err != nil {
		// An NVMe drive and an output shape we cannot parse are settled facts
		// about this device, not conditions that clear on a retry. Everything
		// else — a missing host binary the admin may yet install, a timeout, a
		// busy drive — backs off and stays retryable.
		if errors.Is(err, errNoSGHandle) || errors.Is(err, errEPCUnparsed) {
			entry.permanent = true
			c.log.Debug("EPC timers unavailable for this drive; not retrying", "device", device, "err", err)
			return
		}
		entry.backoff = min(max(entry.backoff*2, epcRetryFloor), epcRetryCeiling)
		entry.nextTry = c.now().Add(entry.backoff)
		c.log.Debug("EPC read failed; backing off", "device", device, "retry_in", entry.backoff, "err", err)
		return
	}

	entry.timers, entry.known = timers, true
	entry.expires = c.now().Add(epcTTL)
	entry.backoff, entry.nextTry = 0, time.Time{}
}

// entry must be called with c.mu held.
func (c *EPCCache) entry(serial string) *epcEntry {
	entry := c.byID[serial]
	if entry == nil {
		entry = &epcEntry{}
		c.byID[serial] = entry
	}
	return entry
}
