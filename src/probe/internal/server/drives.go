package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

// Drive is the response element for GET /drives.
type Drive struct {
	Device string `json:"device"`
	Pool   string `json:"pool,omitempty"`
	Model  string `json:"model"`
	Serial string `json:"serial"`
	State  string `json:"state"`
	// ATAStatus is the raw CHECK POWER MODE reply behind State, absent when the
	// drive did not answer one (#407).
	ATAStatus *drives.ATAStatus `json:"ata_status,omitempty"`
	// Transport gates the state: a scsi drive is UNSUPPORTED and sent nothing (#356).
	Transport drives.Transport `json:"transport"`
	// TrueNAS' configured HDD Standby, verbatim from disk.query (#291).
	HDDStandby string `json:"hdd_standby,omitempty"`
	// TrueNAS' configured APM level, verbatim from disk.query (#20).
	AdvPowerMgmt string `json:"adv_power_mgmt,omitempty"`
	// EPC is nil until a background read has completed for this drive (#238):
	// the first poll that finds it spinning schedules the read, a later one
	// serves the answer. Absent means "not known yet", never a guessed value.
	EPC *drives.EPCTimers `json:"epc,omitempty"`
}

// Pool is the response element for GET /pools. The vdev list is what lets a
// consumer name the drive in trouble, and what makes a pool that reads ONLINE
// while a member rebuilds distinguishable from one that is genuinely fine
// (#209).
type Pool struct {
	Name       string     `json:"name"`
	Health     string     `json:"health"`
	StatusText string     `json:"status_text,omitempty"`
	ErrorsText string     `json:"errors_text,omitempty"`
	Vdevs      []zfs.Vdev `json:"vdevs"`
}

// epcMaxAge reads the caller's EPC freshness bound from `?epc_max_age=<seconds>`
// (#238). The probe holds no copy of the setting: the web service owns it and
// sends it per request, so changing it takes effect on the next poll rather
// than on the next probe restart. A missing or unparseable value takes the
// default, and the range is clamped — this is a query string, not a contract
// with an operator behind it.
func epcMaxAge(r *http.Request) time.Duration {
	seconds, err := strconv.Atoi(r.URL.Query().Get("epc_max_age"))
	if err != nil {
		return drives.DefaultEPCMaxAge
	}
	return drives.ClampEPCMaxAge(time.Duration(seconds) * time.Second)
}

// excludedPools reads ?exclude_pools=a,b: pools switched off in core (#143),
// sent per request like epc_max_age so the probe holds no copy.
func excludedPools(r *http.Request) map[string]bool {
	excluded := map[string]bool{}
	for _, pool := range strings.Split(r.URL.Query().Get("exclude_pools"), ",") {
		if pool = strings.TrimSpace(pool); pool != "" {
			excluded[pool] = true
		}
	}
	return excluded
}

// handleDrives queries every managed device concurrently — one hung drive
// otherwise serialises behind the rest — and omits any whose state or identity
// could not be read. A drive in an excluded pool is sent nothing.
func (s *Server) handleDrives(w http.ResponseWriter, r *http.Request) {
	devices, pools := s.resolveDevices()
	excluded := excludedPools(r)
	if s.excludedFn != nil {
		s.excludedFn(excluded)
	}
	if len(excluded) > 0 {
		devices = slices.DeleteFunc(devices, func(device string) bool { return excluded[pools[device]] })
	}
	maxAge := epcMaxAge(r)
	var standby map[string]string
	if s.hddStandbyFn != nil {
		standby = s.hddStandbyFn()
	}
	var advPower map[string]string
	if s.advPowerFn != nil {
		advPower = s.advPowerFn()
	}
	var identity map[string]platform.DiskIdentity
	if s.identityFn != nil {
		identity = s.identityFn()
	}

	readings := make([]*Drive, len(devices))
	var pending sync.WaitGroup
	for i, device := range devices {
		pending.Add(1)
		go func() {
			defer pending.Done()
			known, haveKnown := platformIdentity(device, identity)
			drive, ok := s.readDrive(device, known.Serial)
			if !ok {
				return
			}
			drive.Pool = pools[device]
			drive.HDDStandby = standby[device]
			drive.AdvPowerMgmt = advPower[device]
			if drive.Transport == drives.TransportSCSI {
				if haveKnown {
					fallBackToPlatformIdentity(drive, known)
				}
			} else {
				if timers, ok := s.epcCache.TimersFor(device, drive.Serial, drive.State, maxAge, s.epcTimersFn); ok {
					drive.EPC = &timers
				}
			}
			readings[i] = drive
		}()
	}
	pending.Wait()

	driveList := make([]Drive, 0, len(devices))
	for _, drive := range readings {
		if drive != nil {
			driveList = append(driveList, *drive)
		}
	}
	writeJSON(w, driveList)
}

// readDrive sends an ATA drive one command per tick, CHECK POWER MODE, and
// takes its identity from the cache (#407). A scsi drive is UNSUPPORTED without
// a command being sent (#355, #356). platformSerial is disk.query's serial for
// the device, which tells the cache a different drive now sits behind it.
func (s *Server) readDrive(device, platformSerial string) (*Drive, bool) {
	transport := s.transportFn(device)
	if transport == drives.TransportSCSI {
		return &Drive{Device: device, State: drives.Unsupported, Transport: transport}, true
	}
	reading, err := s.stateFn(device)
	if err != nil {
		s.log.Warn("state query failed", "device", device, "err", err)
		return nil, false
	}
	if reading.Err != nil {
		level := slog.LevelDebug
		if errors.Is(reading.Err, drives.ErrPassThroughDenied) {
			level = slog.LevelWarn
		}
		s.log.Log(context.Background(), level, "power mode unreadable", "device", device, "err", reading.Err)
	}
	info := s.identity.Identity(device, reading.State, platformSerial, s.inventoryFn)
	return &Drive{
		Device:    device,
		Model:     info.Model,
		Serial:    info.Serial,
		State:     reading.State,
		ATAStatus: reading.Registers,
		Transport: transport,
	}, true
}

func platformIdentity(device string, identity map[string]platform.DiskIdentity) (platform.DiskIdentity, bool) {
	known, found := identity[device]
	if !found {
		known, found = identity["/dev/"+drives.KernelName(device)]
	}
	return known, found
}

// fallBackToPlatformIdentity names a scsi drive, which smartctl is never asked about.
// ATA drives keep smartctl's identity alone: disk.query formats model differently
// (udev underscores), so mixing sources would flip it between awake and asleep polls.
func fallBackToPlatformIdentity(drive *Drive, known platform.DiskIdentity) {
	if drive.Model == "" {
		drive.Model = known.Model
	}
	if drive.Serial == "" {
		drive.Serial = known.Serial
	}
}

// handlePools reads health on demand — one `zpool status` per pool per request
// — since the web service polls this each tick to alert on non-ONLINE pools. A
// pool whose status cannot be read is omitted rather than failing the response,
// mirroring how /drives skips unreadable devices.
func (s *Server) handlePools(w http.ResponseWriter, r *http.Request) {
	poolList := []Pool{}
	if s.poolNamesFn != nil && s.poolStatusFn != nil {
		for _, name := range s.poolNamesFn() {
			status, err := s.poolStatusFn(name)
			if err != nil {
				// Warn, not Debug: an omitted pool looks identical to a pool
				// that no longer exists, which is what the web service's
				// drive-vanished and pool-health alerts key on. Repeats
				// collapse via logthrottle.
				s.log.Warn("pool health read failed — pool omitted from /pools",
					"pool", name, "err", err)
				continue
			}
			poolList = append(poolList, Pool{
				Name:       status.Name,
				Health:     status.Health,
				StatusText: status.StatusText,
				ErrorsText: status.ErrorsText,
				Vdevs:      status.Vdevs,
			})
		}
	}

	s.log.Debug("pools query", "found", len(poolList))
	writeJSON(w, poolList)
}

// handleSleep forces a drive into standby. Returns 204 on success, 400 for a
// missing device parameter, 404 when the device is not one this probe manages,
// 409 when its transport is not ata, and 500 when hdparm exits non-zero.
func (s *Server) handleSleep(w http.ResponseWriter, r *http.Request) {
	device := r.URL.Query().Get("device")
	if device == "" {
		http.Error(w, "missing device parameter", http.StatusBadRequest)
		return
	}

	managed, _ := s.resolveDevices()
	if !slices.Contains(managed, device) {
		// Not a rotational pool member.
		http.Error(w, "device not managed by this probe", http.StatusNotFound)
		return
	}
	// hdparm -y is an ATA command; nothing else is known to be safe to send it.
	if transport := s.transportFn(device); transport != drives.TransportATA {
		http.Error(w, "standby is only sent to ata drives; "+device+" is "+string(transport), http.StatusConflict)
		return
	}

	s.log.Info("standby requested", "device", device)
	if err := s.standbyFn(device); err != nil {
		s.log.Warn("standby failed", "device", device, "err", err)
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
