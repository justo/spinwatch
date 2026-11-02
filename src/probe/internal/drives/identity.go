package drives

import (
	"log/slog"
	"sync"
	"time"
)

const (
	// Model and serial do not change, so the refresh only backstops a swap that
	// discovery missed. One IDENTIFY a day is noise against a standby timer.
	identityRefresh = 24 * time.Hour
	// A 0xff read that finds no serial backs off from here to identityRefresh.
	identityRetryFloor = 5 * time.Minute
)

// identityEntry is one device's slot. generation moves whenever the drive behind
// the device changes, so a read started for the old drive is discarded.
type identityEntry struct {
	info           DiskInfo
	platformSerial string
	generation     uint64
	inflight       bool
	readAt         time.Time
	nextTry        time.Time
	backoff        time.Duration
}

// identityCache keeps smartctl's model and serial per device. Its read sends
// IDENTIFY DEVICE, which restarts some drives' idle timers (#407), so it is
// never on the request path and goes only to a drive that reads 0xff.
type identityCache struct {
	read  InventoryFn
	spawn func(func())
	now   func() time.Time
	log   *slog.Logger

	mu       sync.Mutex
	byDevice map[string]*identityEntry
}

func newIdentityCache(read InventoryFn, spawn func(func()), log *slog.Logger) *identityCache {
	return &identityCache{read: read, spawn: spawn, now: time.Now, log: log, byDevice: map[string]*identityEntry{}}
}

// Identity answers from cache and, when a read is due and the drive reads 0xff
// (active), schedules one. platformSerial is disk.query's serial, "" when unknown.
func (c *identityCache) Identity(device, platformSerial string, active bool) DiskInfo {
	c.mu.Lock()
	entry := c.byDevice[device]
	if entry == nil {
		entry = &identityEntry{info: DiskInfo{Device: device}}
		c.byDevice[device] = entry
	}
	c.noteDiscoverySerial(entry, platformSerial)
	start := active && !entry.inflight && c.due(entry)
	if start {
		entry.inflight = true
	}
	generation := entry.generation
	c.mu.Unlock()

	if start {
		c.spawn(func() { c.refresh(device, entry, generation) })
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return entry.info
}

// noteDiscoverySerial treats a new disk.query serial as a new drive. While
// discovery is stale it reports the old serial, and a swap shows the old
// identity until the next read finds the new one (refresh).
func (c *identityCache) noteDiscoverySerial(entry *identityEntry, platformSerial string) {
	switch {
	case platformSerial == "" || platformSerial == entry.platformSerial:
	case entry.platformSerial == "" || platformSerial == entry.info.Serial:
		entry.platformSerial = platformSerial
	default:
		entry.platformSerial = platformSerial
		c.forget(entry)
	}
}

// forget must be called with c.mu held. An in-flight read stays in flight, so a
// second smartctl never races it, and its answer is discarded.
func (c *identityCache) forget(entry *identityEntry) {
	entry.generation++
	entry.info = DiskInfo{Device: entry.info.Device}
	entry.readAt, entry.nextTry, entry.backoff = time.Time{}, time.Time{}, 0
}

// due must be called with c.mu held.
func (c *identityCache) due(entry *identityEntry) bool {
	now := c.now()
	if now.Before(entry.nextTry) {
		return false
	}
	return entry.info.Serial == "" || now.Sub(entry.readAt) >= identityRefresh
}

func (c *identityCache) refresh(device string, entry *identityEntry, generation uint64) {
	fresh, err := c.read(device)

	c.mu.Lock()
	defer c.mu.Unlock()
	entry.inflight = false
	if entry.generation != generation || c.byDevice[device] != entry {
		return
	}
	if err != nil || fresh.Serial == "" {
		entry.backoff = min(max(entry.backoff*2, identityRetryFloor), identityRefresh)
		entry.nextTry = c.now().Add(entry.backoff)
		c.log.Debug("identity read found no serial; backing off", "device", device, "retry_in", entry.backoff, "err", err)
		return
	}
	if entry.info.Serial != "" && entry.info.Serial != fresh.Serial {
		entry.generation++
		c.log.Info("a different drive answered under the same device", "device", device)
	}
	entry.info = DiskInfo{Device: device, Model: fresh.Model, Serial: fresh.Serial}
	entry.readAt, entry.nextTry, entry.backoff = c.now(), time.Time{}, 0
}

// Retain forgets every device not in devices, so a drive that leaves and comes
// back is read as new.
func (c *identityCache) Retain(devices []string) {
	keep := make(map[string]bool, len(devices))
	for _, device := range devices {
		keep[device] = true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for device := range c.byDevice {
		if !keep[device] {
			delete(c.byDevice, device)
		}
	}
}
