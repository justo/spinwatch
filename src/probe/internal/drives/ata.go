package drives

import (
	"io"
	"log/slog"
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
	identity := a.identity.Identity(device, platformSerial, power.State == ActiveOrIdle)
	return ATAReading{PowerReading: power, Identity: identity}, nil
}

// Retain forgets cached identity for every device not polled this tick.
func (a *ATA) Retain(devices []string) { a.identity.Retain(devices) }
