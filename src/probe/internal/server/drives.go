package server

import (
	"net/http"
	"os"
	"path/filepath"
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
	// TrueNAS' configured HDD Standby, verbatim from disk.query (#291).
	HDDStandby   string `json:"hdd_standby,omitempty"`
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

// handleDrives queries every managed device concurrently — one hung drive
// otherwise serialises behind the rest — and omits any whose state or identity
// could not be read.
func (s *Server) handleDrives(w http.ResponseWriter, r *http.Request) {
	devices, pools := s.resolveDevices()
	maxAge := epcMaxAge(r)
	var power map[string]platform.PowerConfig
	if s.powerFn != nil {
		power = s.powerFn()
	}

	readings := make([]*Drive, len(devices))
	var pending sync.WaitGroup
	for i, device := range devices {
		pending.Add(1)
		go func() {
			defer pending.Done()
			state, err := s.stateFn(device)
			if err != nil {
				s.log.Warn("state query failed", "device", device, "err", err)
				return
			}
			info, err := s.inventoryFn(device)
			if err != nil {
				s.log.Warn("inventory query failed", "device", device, "err", err)
				return
			}
			drive := &Drive{
				Device: device,
				Pool:   pools[device],
				Model:  info.Model,
				Serial: info.Serial,
				State:  state,
			}
			drive.HDDStandby = power[device].HDDStandby
			drive.AdvPowerMgmt = power[device].AdvPowerMgmt
			if timers, ok := s.epcCache.TimersFor(device, info.Serial, state, maxAge, s.epcTimersFn); ok {
				drive.EPC = &timers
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
// and 500 when hdparm exits non-zero.
func (s *Server) handleSleep(w http.ResponseWriter, r *http.Request) {
	device := r.URL.Query().Get("device")
	if device == "" {
		http.Error(w, "missing device parameter", http.StatusBadRequest)
		return
	}

	managed, _ := s.resolveDevices()
	if !slices.Contains(managed, device) {
		// Not in the allowlist, or not a rotational pool device. Either way
		// 404, which leaks nothing about which.
		http.Error(w, "device not managed by this probe", http.StatusNotFound)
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

// isRotational fails open: an unreadable /sys entry means assume HDD rather
// than silently drop the drive.
func isRotational(devicePath string) bool {
	return isRotationalSys(devicePath, "/sys/block")
}

func isRotationalSys(devicePath, sysBlock string) bool {
	name := filepath.Base(devicePath)
	data, err := os.ReadFile(filepath.Join(sysBlock, name, "queue/rotational"))
	if err != nil {
		return true
	}
	return strings.TrimSpace(string(data)) == "1"
}
