package drives

import (
	"io"
	"log/slog"
	"maps"
	"slices"
	"sync"
	"time"
)

// ATAConfig wires an ATA. A zero field takes the production default noted
// beside it.
type ATAConfig struct {
	PassThrough PassThroughFn // the real SG_IO CHECK POWER MODE
	Inventory   InventoryFn   // smartctl --info
	Wait        time.Duration // DefaultPowerModeWait
	Spawn       func(func())  // a goroutine: identity reads stay off the request path
	Log         *slog.Logger
}

// ATA is everything an ATA drive is sent on a poll: one CHECK POWER MODE, with
// identity served from a cache that reads only while the drive reads 0xff (#407).
type ATA struct {
	power    *powerModeReader
	identity *identityCache

	mu        sync.Mutex
	last      map[string]PowerReading
	standbys  map[string]int       // Standby calls in flight
	standbyAt map[string]time.Time // when the latest one returned
}

func NewATA(cfg ATAConfig) *ATA {
	if cfg.PassThrough == nil {
		cfg.PassThrough = checkPowerMode
	}
	if cfg.Inventory == nil {
		cfg.Inventory = Inventory
	}
	if cfg.Wait <= 0 {
		cfg.Wait = DefaultPowerModeWait
	}
	if cfg.Spawn == nil {
		cfg.Spawn = func(f func()) { go f() }
	}
	if cfg.Log == nil {
		cfg.Log = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	return &ATA{
		power:     newPowerModeReader(cfg.PassThrough, cfg.Wait),
		identity:  newIdentityCache(cfg.Inventory, cfg.Spawn, cfg.Log),
		last:      map[string]PowerReading{},
		standbys:  map[string]int{},
		standbyAt: map[string]time.Time{},
	}
}

// ATAReading is one drive's poll: its power state and its cached identity.
type ATAReading struct {
	PowerReading
	Identity DiskInfo
}

// Read polls device, whose whole disk is kernelName (KernelName, resolved once
// by the caller). platformSerial is disk.query's serial, "" when unknown. Only an
// invalid device path is an error; every other failure is Unreadable.
func (a *ATA) Read(device, kernelName, platformSerial string) (ATAReading, error) {
	power, err := a.power.Read("/dev/" + kernelName)
	if err != nil {
		return ATAReading{}, err
	}
	a.mu.Lock()
	a.last[device] = power
	a.mu.Unlock()
	identity := a.identity.Identity(device, platformSerial, power.Awake)
	return ATAReading{PowerReading: power, Identity: identity}, nil
}

// Last is device's most recent power reading, sending nothing: the zero reading,
// which is not awake, for a device the last poll left out or one whose command
// was sent before its latest Standby returned.
func (a *ATA) Last(device string) PowerReading {
	a.mu.Lock()
	defer a.mu.Unlock()
	last := a.last[device]
	if a.standbys[device] > 0 || !last.submittedAt.After(a.standbyAt[device]) {
		return PowerReading{}
	}
	return last
}

// Standby runs send, after which Last trusts only a command sent later: a poll
// that overlaps it can report the drive as it was before.
func (a *ATA) Standby(device string, send StandbyFn) error {
	a.mu.Lock()
	a.standbys[device]++
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.standbys[device]--
		a.standbyAt[device] = time.Now()
	}()
	return send(device)
}

// Retain forgets the identity and last reading of every device not polled this tick.
func (a *ATA) Retain(devices []string) {
	a.identity.Retain(devices)
	a.mu.Lock()
	defer a.mu.Unlock()
	maps.DeleteFunc(a.last, func(device string, _ PowerReading) bool { return !slices.Contains(devices, device) })
}
