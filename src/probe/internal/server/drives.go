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
	// disk.query's serial for a drive smartctl has not read yet, apart from Serial
	// so the sources never mix: it stops core matching by device name (#618).
	PlatformSerial string `json:"platform_serial,omitempty"`
	State          string `json:"state"`
	// ATAStatus is the raw CHECK POWER MODE reply behind State, absent when the
	// drive did not answer one (#407).
	ATAStatus *drives.ATAStatus `json:"ata_status,omitempty"`
	CheckedAt int64             `json:"checked_at,omitempty"`
	// Transport gates the state: a scsi drive is UNSUPPORTED and sent nothing (#356).
	Transport drives.Transport `json:"transport"`
	// TrueNAS' configured HDD Standby, verbatim from disk.query (#291).
	HDDStandby string `json:"hdd_standby,omitempty"`
	// TrueNAS' configured APM level, verbatim from disk.query (#20).
	AdvPowerMgmt string `json:"adv_power_mgmt,omitempty"`
	// EPC is absent until a background read completes (#238), and present with
	// status "retired" and no timers once reads have given up (#416).
	EPC *drives.EPCReading `json:"epc,omitempty"`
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
	Unreadable bool       `json:"unreadable,omitempty"`
	// HasZvols is absent when it could not be read, never false (#677).
	HasZvols *bool `json:"has_zvols,omitempty"`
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

// handleDrives polls every managed device concurrently — one hung drive
// otherwise serialises behind the rest. A drive is omitted only when its path is
// invalid; one in an excluded pool is sent nothing unless it is an idle spare.
func (s *Server) handleDrives(w http.ResponseWriter, r *http.Request) {
	devices, pools := s.resolveDevices()
	idle := s.idleSpares(devices, pools)
	excluded := excludedPools(r)
	if s.excludedFn != nil {
		s.excludedFn(excluded)
	}
	// An idle spare is in no pool, so switching its pool off does not drop it.
	if len(excluded) > 0 {
		devices = slices.DeleteFunc(devices, func(device string) bool { return excluded[pools[device]] && !idle[device] })
	}
	s.ata.Retain(devices)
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
			drive, ok := s.readDrive(device, identity, maxAge, platform.StandbyTimer(standby[device]))
			if !ok {
				return
			}
			if !idle[device] {
				drive.Pool = pools[device]
			}
			drive.HDDStandby = standby[device]
			drive.AdvPowerMgmt = advPower[device]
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

// spareMemory is each pool's last known AVAIL spares: a failed read keeps them
// for spareMemoryTTL, or the spare would rejoin its pool for a tick (#380).
type spareMemory struct {
	mu       sync.Mutex
	known    map[string]spareRead
	inflight map[string]bool
	tried    map[string]time.Time
}

type spareRead struct {
	spares []string
	at     time.Time
}

const (
	spareMemoryTTL = 2 * time.Minute
	spareRetry     = 15 * time.Second
)

// idleSpares names the AVAIL spares in the polled pools, which /drives reports in
// no pool (#380). It never runs zpool: a pool not yet read is read in the background.
func (s *Server) idleSpares(devices []string, pools map[string]string) map[string]bool {
	idle := map[string]bool{}
	if s.cachedSpares == nil {
		return idle
	}
	m := &s.spares
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.known == nil {
		m.known, m.inflight, m.tried = map[string]spareRead{}, map[string]bool{}, map[string]time.Time{}
	}
	now := time.Now()
	polled := map[string]bool{}
	for _, device := range devices {
		if pool := pools[device]; pool != "" {
			polled[pool] = true
		}
	}
	for pool := range m.known {
		if !polled[pool] {
			delete(m.known, pool)
		}
	}
	for pool := range polled {
		spares, at, ok := s.cachedSpares(pool)
		if ok {
			m.known[pool] = spareRead{spares: spares, at: at}
		}
		stale := !ok || now.Sub(at) > spareMemoryTTL
		if stale && s.poolStatusFn != nil && !m.inflight[pool] && now.Sub(m.tried[pool]) >= spareRetry {
			m.inflight[pool], m.tried[pool] = true, now
			go func() {
				s.poolStatusFn(context.Background(), pool) //nolint:errcheck // it fills the cache read above
				m.mu.Lock()
				delete(m.inflight, pool)
				m.mu.Unlock()
			}()
		}
		if read, ok := m.known[pool]; ok && now.Sub(read.at) <= spareMemoryTTL {
			for _, spare := range read.spares {
				device := drives.ParentDevice(spare)
				if pools[device] == pool {
					idle[device] = true
				}
			}
		}
	}
	return idle
}

// readDrive sends an ATA drive one command, CHECK POWER MODE, with identity and
// EPC timers from caches (#407, #416). A scsi drive is UNSUPPORTED and sent
// nothing (#355, #356).
func (s *Server) readDrive(device string, identity map[string]platform.DiskIdentity, maxAge, standby time.Duration) (*Drive, bool) {
	name := drives.KernelName(device)
	known, haveKnown := platformIdentity(device, name, identity)
	transport := s.transportFn(name)
	if transport == drives.TransportSCSI {
		drive := &Drive{Device: device, State: drives.Unsupported, Transport: transport}
		// Only a drive smartctl never reads takes disk.query's identity: its model is
		// udev-shaped, so mixing sources would flip an ATA drive's between polls.
		if haveKnown {
			drive.Model, drive.Serial = known.Model, known.Serial
		}
		return drive, true
	}
	reading, err := s.ata.Read(device, name, known.Serial)
	if err != nil {
		s.log.Warn("drive not polled", "device", device, "err", err)
		return nil, false
	}
	if reading.Err != nil {
		level := slog.LevelDebug
		if errors.Is(reading.Err, drives.ErrPassThroughDenied) {
			level = slog.LevelWarn
		}
		s.log.Log(context.Background(), level, "power mode unreadable", "device", device, "err", reading.Err)
	}
	drive := &Drive{
		Device:    device,
		Model:     reading.Identity.Model,
		Serial:    reading.Identity.Serial,
		State:     reading.State,
		ATAStatus: reading.Registers,
		Transport: transport,
	}
	// UNVALIDATED(#355): equal to smartctl's on libata; if a SAS HBA respells it, every
	// restart silently puts the drive on a second row, wakes included, until smartctl reads it.
	if drive.Serial == "" && !sharedSerial(identity, known.Serial) {
		drive.PlatformSerial = known.Serial
	}
	if !reading.CheckedAt.IsZero() {
		drive.CheckedAt = reading.CheckedAt.UnixMilli()
	}
	epc := drives.EPCQuery{Device: device, Serial: drive.Serial, Awake: reading.Awake, Standby: standby, MaxAge: maxAge}
	if reading, ok := s.epcCache.TimersFor(epc, s.epcTimersFn); ok {
		drive.EPC = &reading
	}
	return drive, true
}

// sharedSerial: a USB hub can report one serial for every disk behind it, which
// identifies none of them.
func sharedSerial(identity map[string]platform.DiskIdentity, serial string) bool {
	disks := 0
	for _, disk := range identity {
		if disk.Serial == serial {
			disks++
		}
	}
	return disks > 1
}

func platformIdentity(device, kernelName string, identity map[string]platform.DiskIdentity) (platform.DiskIdentity, bool) {
	known, found := identity[device]
	if !found {
		known, found = identity["/dev/"+kernelName]
	}
	return known, found
}

// Core gives each request five seconds. Leave room to return healthy peers when a pool stalls.
const poolsReadBudget = 4 * time.Second

func (s *Server) handlePools(w http.ResponseWriter, r *http.Request) {
	poolList := []Pool{}
	if s.poolNamesFn != nil && s.poolStatusFn != nil {
		ctx, cancel := context.WithTimeout(r.Context(), poolsReadBudget)
		defer cancel()
		names := s.poolNamesFn()
		poolList = make([]Pool, len(names))
		var reads sync.WaitGroup
		for i, name := range names {
			reads.Go(func() { poolList[i] = s.readPool(ctx, name) })
		}
		reads.Wait()
	}

	s.log.Debug("pools query", "found", len(poolList))
	writeJSON(w, poolList)
}

func (s *Server) readPool(ctx context.Context, name string) Pool {
	status, err := s.poolStatusFn(ctx, name)
	if err != nil {
		s.log.Warn("pool health read failed; pool listed as unreadable", "pool", name, "err", err)
		return Pool{Name: name, Health: "UNKNOWN", Vdevs: []zfs.Vdev{}, Unreadable: true}
	}
	return Pool{
		Name:       status.Name,
		Health:     status.Health,
		StatusText: status.StatusText,
		ErrorsText: status.ErrorsText,
		Vdevs:      status.Vdevs,
		HasZvols:   s.hasZvols(name),
	}
}

func (s *Server) hasZvols(pool string) *bool {
	if s.zvolsFn == nil {
		return nil
	}
	found, err := s.zvolsFn(pool)
	if err != nil {
		s.log.Warn("zvol presence unreadable", "pool", pool, "err", err)
		return nil
	}
	return &found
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
	if transport := s.transportFn(drives.KernelName(device)); transport != drives.TransportATA {
		http.Error(w, "standby is only sent to ata drives; "+device+" is "+string(transport), http.StatusConflict)
		return
	}

	s.log.Info("standby requested", "device", device)
	if err := s.ata.Standby(device, s.standbyFn); err != nil {
		s.log.Warn("standby failed", "device", device, "err", err)
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
