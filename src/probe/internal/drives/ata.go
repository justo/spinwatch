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

	mu   sync.Mutex
	last map[string]PowerReading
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
		power:    newPowerModeReader(cfg.PassThrough, cfg.Wait),
		identity: newIdentityCache(cfg.Inventory, cfg.Spawn, cfg.Log),
		last:     map[string]PowerReading{},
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
// which is not awake, for a device the last poll left out.
func (a *ATA) Last(device string) PowerReading {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.last[device]
}

// Forget drops device's last reading, for a caller about to change its power state.
func (a *ATA) Forget(device string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.last, device)
}

// Retain forgets the identity and last reading of every device not polled this tick.
func (a *ATA) Retain(devices []string) {
	a.identity.Retain(devices)
	a.mu.Lock()
	defer a.mu.Unlock()
	maps.DeleteFunc(a.last, func(device string, _ PowerReading) bool { return !slices.Contains(devices, device) })
}
