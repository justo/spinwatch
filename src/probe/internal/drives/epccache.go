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

	// epcRetryFloor bounds every retry, whatever the standby timer says.
	// UNVALIDATED(#422): picked, not measured; too short and retries hold a drive awake, silently.
	epcRetryFloor = time.Hour
	// epcMaxFailures transient failures in a row retire a drive until the probe
	// restarts; a success resets the count. Why three: src/probe/CLAUDE.md.
	epcMaxFailures = 3
)

// EPCStatus says whether the cache is still reading a drive's timers.
type EPCStatus string

const (
	EPCStatusOK EPCStatus = "ok"
	// EPCStatusRetired: epcMaxFailures reads failed in a row and none will be
	// tried again until the probe restarts.
	EPCStatusRetired EPCStatus = "retired"
)

// EPCReading is what GET /drives serves as `epc`. Timers is nil, and its fields
// absent, for a retired drive with no reading young enough to serve.
type EPCReading struct {
	Status EPCStatus `json:"status"`
	// ReadAt is when the timers were read, in Unix seconds; 0 with no timers.
	ReadAt int64 `json:"read_at,omitempty"`
	*EPCTimers
}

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

// readGap is the least time between two reads of a drive with a standby timer:
// one whose timer a read restarted still gets a whole period to sleep in.
// UNVALIDATED(#422): 2× is a margin, not a measurement; too small and reads hold the drive awake, silently.
func readGap(standby time.Duration) time.Duration { return 2 * standby }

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

func (e *epcEntry) retired() bool { return e.failures >= epcMaxFailures }

// standby is the longer of TrueNAS' timer and the drive's own enabled Standby Z,
// which firmware may keep without TrueNAS mirroring it there.
func (e *epcEntry) standby(q EPCQuery) time.Duration {
	if z := e.timers.StandbyZ; e.known && z != nil && z.Enabled {
		return max(q.Standby, time.Duration(z.Ms)*time.Millisecond)
	}
	return q.Standby
}

// due must be called with c.mu held. With no timer known a retry waits a whole
// refresh interval, since there is nothing to space it against.
func (e *epcEntry) due(now time.Time, q EPCQuery) bool {
	gap := readGap(e.standby(q))
	switch {
	case e.inflight || e.permanent || e.retired():
		return false
	case e.failures > 0 && gap == 0:
		return now.Sub(e.failedAt) >= max(q.MaxAge, epcRetryFloor)
	case e.failures > 0:
		return now.Sub(e.failedAt) >= max(gap, epcRetryFloor)
	case !e.known:
		return true
	default:
		return now.Sub(e.readAt) >= max(q.MaxAge, gap)
	}
}

// serve must be called with c.mu held. A retired drive's reading is dropped once
// older than maxAge, since nothing will refresh it.
func (e *epcEntry) serve(now time.Time, maxAge time.Duration) (EPCReading, bool) {
	reading := EPCReading{Status: EPCStatusOK}
	if e.retired() {
		reading.Status = EPCStatusRetired
	}
	if e.known && (!e.retired() || now.Sub(e.readAt) < maxAge) {
		timers := e.timers
		reading.EPCTimers, reading.ReadAt = &timers, e.readAt.Unix()
		return reading, true
	}
	return reading, e.retired()
}

// EPCCacheConfig wires an EPCCache. A zero field takes the production default.
type EPCCacheConfig struct {
	Log   *slog.Logger
	Now   func() time.Time // time.Now
	Spawn func(func())     // a goroutine: reads stay off the request path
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

func NewEPCCache(cfg EPCCacheConfig) *EPCCache {
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Spawn == nil {
		cfg.Spawn = func(f func()) { go f() }
	}
	return &EPCCache{byID: make(map[string]*epcEntry), log: cfg.Log, now: cfg.Now, spawn: cfg.Spawn}
}

// TimersFor answers from cache and never blocks. When a read is due and the drive
// reads 0xff it schedules one in the background; a stale reading keeps being
// served meanwhile, since last known beats nothing.
func (c *EPCCache) TimersFor(q EPCQuery, read EPCTimersFn) (EPCReading, bool) {
	if q.Serial == "" || read == nil {
		return EPCReading{}, false
	}
	q.MaxAge = ClampEPCMaxAge(q.MaxAge)

	c.mu.Lock()
	entry := c.entry(q.Serial)
	now := c.now()
	start := q.Awake && entry.due(now, q)
	if start {
		entry.inflight = true
	}
	reading, ok := entry.serve(now, q.MaxAge)
	c.mu.Unlock()

	if start {
		c.spawn(func() { c.refresh(q.Device, q.Serial, read) })
	}
	return reading, ok
}

func (c *EPCCache) refresh(device, serial string, read EPCTimersFn) {
	c.log.Debug("EPC read starting", "device", device)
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
		// A drive without EPC will not grow it, so that answer is never re-asked.
		entry.permanent = !timers.Supported
	// An NVMe drive and an output shape we cannot parse are settled facts about
	// this device; nothing else is, so it is retried while the drive allows.
	case errors.Is(err, errNoSGHandle) || errors.Is(err, errEPCUnparsed):
		entry.permanent = true
		c.log.Debug("EPC timers unavailable for this drive; not retrying", "device", device, "err", err)
	default:
		entry.failures++
		entry.failedAt = c.now()
		if entry.retired() {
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
