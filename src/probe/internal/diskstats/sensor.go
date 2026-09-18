package diskstats

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

// Sampled often enough that a wake's bracketing sample is close to the
// transition, and cheap enough to afford it: one file read for every device.
const defaultPollInterval = 5 * time.Second

// DefaultCapacity holds ~42 minutes per device at the default interval, which
// covers any attribution window a wake can ask about.
const DefaultCapacity = 500

type Sensor struct {
	store     *Store
	read      func() (string, error)
	isWhole   func(device string) bool
	devicesFn func() []string
	interval  time.Duration
	log       *slog.Logger
}

// NewSensor watches the devices devicesFn lists; an empty list means every
// whole disk the kernel reports.
func NewSensor(store *Store, devicesFn func() []string, log *slog.Logger) *Sensor {
	return &Sensor{
		store:     store,
		read:      readDiskstats,
		isWhole:   isWholeDisk,
		devicesFn: devicesFn,
		interval:  defaultPollInterval,
		log:       log,
	}
}

func (s *Sensor) Name() string { return "diskstats" }

func (s *Sensor) Run(ctx context.Context) error {
	ticker := time.NewTicker(s.interval)
	defer ticker.Stop()
	s.sample()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
			s.sample()
		}
	}
}

func (s *Sensor) sample() {
	data, err := s.read()
	if err != nil {
		s.log.Debug("diskstats read failed", "err", err)
		return
	}
	now := time.Now()
	wanted := set(s.devicesFn())
	for _, row := range parseDiskstats(data) {
		if len(wanted) > 0 {
			if !wanted[row.Device] {
				continue
			}
		} else if !s.isWhole(row.Device) {
			continue
		}
		s.store.Add(Sample{Device: row.Device, At: now, Counters: row.Counters})
	}
}

func set(names []string) map[string]bool {
	if len(names) == 0 {
		return nil
	}
	out := make(map[string]bool, len(names))
	for _, n := range names {
		out[n] = true
	}
	return out
}

// isWholeDisk tests for a /sys/block entry. Partitions live under their parent
// there, so this excludes them without pattern-matching names — a ZFS member
// may have no partition row at all while its peers on other pools do (#240).
func isWholeDisk(device string) bool {
	if device == "" || filepath.Base(device) != device {
		return false
	}
	_, err := os.Stat(filepath.Join("/sys/block", device))
	return err == nil
}

// readDiskstats needs no hostcmd entry: procfs is a plain file read, visible in
// any mount namespace sharing the host kernel, and it never touches a drive.
func readDiskstats() (string, error) {
	raw, err := os.ReadFile("/proc/diskstats")
	if err != nil {
		return "", err
	}
	return string(raw), nil
}
