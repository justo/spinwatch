package drives

import (
	"errors"
	"io"
	"log/slog"
	"sync"
	"time"
)

const (
	// DefaultEPCMaxAge bounds how stale a cached reading can get when the caller
	// names no bound of its own. TrueNAS never writes EPC, but firmware that
	// mirrors `hdparm -S` into Standby Z moves it at boot and on disk.update
	// (#226), so a reading cached for the life of the process can go stale.
	// UNVALIDATED(#284): six hours is a guess at how often disk.update rewrites
	// these timers. Too long serves a stale reading as current; too short forks
	// openSeaChest more than the drives warrant.
	DefaultEPCMaxAge = 6 * time.Hour

	// MinEPCMaxAge / MaxEPCMaxAge clamp what a caller may ask for. The floor is
	// not a fork-rate guard — the awake gate and the read spacing are — it is
	// the point below which a re-read tells the user nothing new, since nothing
	// but disk.update moves these timers.
	MinEPCMaxAge = 5 * time.Minute
	MaxEPCMaxAge = 30 * 24 * time.Hour

	// epcRetryFloor is the least time between a failed read and the next attempt,
	// whatever the drive's standby timer says.
	epcRetryFloor = time.Hour
	// epcMaxFailures transient failures in a row retire a drive until the probe
	// restarts; a success resets the count. Why three: src/probe/CLAUDE.md.
	epcMaxFailures = 3
)

// ClampEPCMaxAge folds an out-of-range or absent request onto the supported
// window. Zero means "not asked for" and takes the default.
func ClampEPCMaxAge(d time.Duration) time.Duration {
	if d <= 0 {
		return DefaultEPCMaxAge
	}
	return min(max(d, MinEPCMaxAge), MaxEPCMaxAge)
}

// EPCQuery is one drive's poll, as far as its EPC timers are concerned.
type EPCQuery struct {
	Device, Serial string
	// Awake is PowerReading.Awake: a read starts only on a 0xff tick.
	Awake bool
	// Standby is the drive's configured HDD Standby, 0 when unknown or ALWAYS ON.
	Standby time.Duration
	// MaxAge is the caller's freshness bound, clamped by ClampEPCMaxAge.
	MaxAge time.Duration
}

// readGap is the least time between two reads of a drive with a standby timer.
// Twice the timer leaves a drive whose timer a read restarted a whole period to
// sleep in before the next read may start, so reads alone cannot keep it awake.
func readGap(standby time.Duration) time.Duration { return 2 * standby }

// refreshAfter is how old a good reading gets before it is re-read.
func refreshAfter(q EPCQuery) time.Duration { return max(q.MaxAge, readGap(q.Standby)) }

// retryAfter is how long a transient failure holds the next attempt off. With no
// timer known there is nothing to space against, so it waits a full refresh.
func retryAfter(q EPCQuery) time.Duration {
	if q.Standby <= 0 {
		return max(q.MaxAge, epcRetryFloor)
	}
	return max(readGap(q.Standby), epcRetryFloor)
}

// epcEntry is one drive's cache slot. Times are stored as when things happened,
// never as expiries, so a changed max age or standby timer applies at once.
type epcEntry struct {
	timers    EPCTimers
	known     bool
	readAt    time.Time
	failedAt  time.Time
	failures  int
	permanent bool
	inflight  bool
}

// due must be called with c.mu held.
func (e *epcEntry) due(now time.Time, q EPCQuery) bool {
	switch {
	case e.inflight || e.permanent || e.failures >= epcMaxFailures:
		return false
	case e.failures > 0:
		return now.Sub(e.failedAt) >= retryAfter(q)
	case !e.known:
		return true
	default:
		return now.Sub(e.readAt) >= refreshAfter(q)
	}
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

// TimersFor answers from cache and never blocks. When a read is due and the drive
// reads 0xff it schedules one in the background; a stale reading keeps being
// served meanwhile, since last known beats nothing.
func (c *EPCCache) TimersFor(q EPCQuery, read EPCTimersFn) (EPCTimers, bool) {
	if q.Serial == "" || read == nil {
		return EPCTimers{}, false
	}
	q.MaxAge = ClampEPCMaxAge(q.MaxAge)

	c.mu.Lock()
	entry := c.entry(q.Serial)
	start := q.Awake && entry.due(c.now(), q)
	if start {
		entry.inflight = true
	}
	timers, known := entry.timers, entry.known
	c.mu.Unlock()

	if start {
		c.spawn(func() { c.refresh(q.Device, q.Serial, read) })
	}
	return timers, known
}

func (c *EPCCache) refresh(device, serial string, read EPCTimersFn) {
	timers, err := read(device)

	c.mu.Lock()
	defer c.mu.Unlock()
	entry := c.entry(serial)
	entry.inflight = false

	switch {
	case err == nil:
		entry.timers, entry.known = timers, true
		entry.readAt = c.now()
		entry.failures, entry.failedAt = 0, time.Time{}
	// An NVMe drive and an output shape we cannot parse are settled facts about
	// this device; nothing else is, so it is retried while the drive allows.
	case errors.Is(err, errNoSGHandle) || errors.Is(err, errEPCUnparsed):
		entry.permanent = true
		c.log.Debug("EPC timers unavailable for this drive; not retrying", "device", device, "err", err)
	default:
		entry.failures++
		entry.failedAt = c.now()
		if entry.failures >= epcMaxFailures {
			c.log.Warn("EPC timers unread; not retrying until the probe restarts", "device", device, "failures", entry.failures, "err", err)
			return
		}
		c.log.Debug("EPC read failed", "device", device, "failures", entry.failures, "err", err)
	}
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
