package drives

import (
	"sync"
	"time"
)

const (
	// A drive's model and serial do not change, so the refresh is only a
	// backstop for a swap discovery missed (middlewared down, layout stale). One
	// IDENTIFY a day is negligible against the one every 30s that #407 removed.
	identityRefresh = 24 * time.Hour
	// A read made while awake that still found no serial is retried this often,
	// never per tick.
	identityRetry = time.Hour
)

type identityEntry struct {
	info           DiskInfo
	readAt         time.Time
	readAwake      bool
	platformSerial string
	inflight       bool
}

// IdentityCache keeps smartctl's model and serial per device so the identity
// read (IDENTIFY DEVICE) is never sent on a poll tick (#407). See the
// `internal/drives/identity.go` row for when it reads.
type IdentityCache struct {
	mu       sync.Mutex
	byDevice map[string]*identityEntry
	now      func() time.Time
}

func NewIdentityCache() *IdentityCache {
	return &IdentityCache{byDevice: map[string]*identityEntry{}, now: time.Now}
}

// Identity answers from cache, reading with read only when due. state is this
// tick's power state; platformSerial is disk.query's serial for the device, ""
// when unknown.
func (c *IdentityCache) Identity(device, state, platformSerial string, read InventoryFn) DiskInfo {
	c.mu.Lock()
	entry := c.byDevice[device]
	if entry != nil && entry.platformSerial != "" && platformSerial != "" && entry.platformSerial != platformSerial {
		entry = nil // a different drive under the same kernel name
	}
	if entry == nil {
		entry = &identityEntry{info: DiskInfo{Device: device}}
		c.byDevice[device] = entry
	}
	if platformSerial != "" {
		entry.platformSerial = platformSerial
	}
	now := c.now()
	start := !entry.inflight && c.due(entry, state, now)
	if start {
		entry.inflight = true
	}
	info := entry.info
	c.mu.Unlock()

	if !start {
		return info
	}

	fresh, err := read(device)

	c.mu.Lock()
	defer c.mu.Unlock()
	entry.inflight = false
	entry.readAt = now
	entry.readAwake = isSpinning(state)
	// A read that came back empty (the drive dozed off between the power check
	// and IDENTIFY, or smartctl failed) never blanks an identity already known.
	if err == nil && fresh.Serial != "" {
		fresh.Device = device
		entry.info = fresh
	} else if err == nil && entry.info.Serial == "" && entry.info.Model == "" {
		entry.info.Model = fresh.Model
	}
	return entry.info
}

// due must be called with c.mu held.
func (c *IdentityCache) due(entry *identityEntry, state string, now time.Time) bool {
	if entry.readAt.IsZero() {
		return true
	}
	if entry.info.Serial == "" {
		if !isSpinning(state) {
			return false
		}
		return !entry.readAwake || now.Sub(entry.readAt) >= identityRetry
	}
	return state == ActiveOrIdle && now.Sub(entry.readAt) >= identityRefresh
}
