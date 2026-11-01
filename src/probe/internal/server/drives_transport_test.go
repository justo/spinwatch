package server

import (
	"net/http"
	"sync/atomic"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/platform"
)

func transportOpts(transports map[string]drives.Transport) (Config, *atomic.Int32) {
	var driveCommands atomic.Int32
	opts := defaultOpts()
	devices := make([]string, 0, len(transports))
	for device := range transports {
		devices = append(devices, device)
	}
	opts.Pools = poolsOf(devices...)
	opts.Transport = func(device string) drives.Transport { return transports[device] }
	opts.State = func(string) (drives.PowerReading, error) {
		driveCommands.Add(1)
		return drives.PowerReading{State: "ACTIVE"}, nil
	}
	opts.Inventory = func(device string) (drives.DiskInfo, error) {
		driveCommands.Add(1)
		return drives.DiskInfo{Device: device, Model: "TestModel", Serial: "SN001"}, nil
	}
	return opts, &driveCommands
}

func drivesByDevice(t *testing.T, opts Config) map[string]Drive {
	t.Helper()
	var list []Drive
	mustDecodeJSON(t, doGet(t, buildServer(opts).Handler(), "/drives"), &list)
	byDevice := map[string]Drive{}
	for _, d := range list {
		byDevice[d.Device] = d
	}
	return byDevice
}

func TestHandleDrives_SCSIIsUnsupportedAndNeverQueried(t *testing.T) {
	opts, calls := transportOpts(map[string]drives.Transport{"/dev/sdc": drives.TransportSCSI})
	opts.EPCTimers = func(string) (drives.EPCTimers, error) {
		t.Error("openSeaChest must never be run against a scsi drive")
		return drives.EPCTimers{}, nil
	}
	got := drivesByDevice(t, opts)["/dev/sdc"]
	if got.State != drives.Unsupported || got.Transport != drives.TransportSCSI {
		t.Errorf("drive = %+v, want UNSUPPORTED / scsi", got)
	}
	if n := calls.Load(); n != 0 {
		t.Errorf("%d commands sent to a scsi drive, want 0", n)
	}
}

// unknown and nvme keep today's path: only positive evidence of SCSI stops a read.
func TestHandleDrives_NonSCSITransportsAreRead(t *testing.T) {
	opts, calls := transportOpts(map[string]drives.Transport{
		"/dev/sda":     drives.TransportATA,
		"/dev/sdb":     drives.TransportUnknown,
		"/dev/nvme0n1": drives.TransportNVMe,
	})
	got := drivesByDevice(t, opts)
	for device, transport := range map[string]drives.Transport{
		"/dev/sda":     drives.TransportATA,
		"/dev/sdb":     drives.TransportUnknown,
		"/dev/nvme0n1": drives.TransportNVMe,
	} {
		if got[device].State != "ACTIVE" || got[device].Transport != transport {
			t.Errorf("%s = %+v, want ACTIVE / %s", device, got[device], transport)
		}
	}
	if n := calls.Load(); n != 6 {
		t.Errorf("%d drive commands, want 6 (power mode + first-sight identity per drive)", n)
	}
}

func TestHandleDrives_PlatformIdentityNamesOnlySCSIDrives(t *testing.T) {
	opts, _ := transportOpts(map[string]drives.Transport{
		"/dev/sda": drives.TransportATA,
		"/dev/sdb": drives.TransportATA,
		"/dev/sdc": drives.TransportSCSI,
	})
	opts.Inventory = func(device string) (drives.DiskInfo, error) {
		if device == "/dev/sda" {
			return drives.DiskInfo{Device: device, Model: "SMART MODEL", Serial: "SMART123"}, nil
		}
		return drives.DiskInfo{Device: device}, nil // asleep: smartctl answers no identity
	}
	opts.Identity = func() map[string]platform.DiskIdentity {
		return map[string]platform.DiskIdentity{
			"/dev/sda": {Model: "MW_MODEL", Serial: "MW-A"},
			"/dev/sdb": {Model: "MW_MODEL", Serial: "MW-B"},
			"/dev/sdc": {Serial: "MW-C"},
		}
	}
	got := drivesByDevice(t, opts)
	if d := got["/dev/sda"]; d.Serial != "SMART123" || d.Model != "SMART MODEL" {
		t.Errorf("sda = %+v, want smartctl's identity to win", d)
	}
	if d := got["/dev/sdb"]; d.Serial != "" || d.Model != "" {
		t.Errorf("sdb = %+v, want a sleeping ATA drive left as smartctl answered", d)
	}
	if d := got["/dev/sdc"]; d.Serial != "MW-C" || d.Model != "" {
		t.Errorf("sdc = %+v, want disk.query's serial and no model", d)
	}
}

func TestHandleSleep_RefusesNonATA(t *testing.T) {
	for _, transport := range []drives.Transport{drives.TransportSCSI, drives.TransportNVMe, drives.TransportUnknown} {
		opts, _ := transportOpts(map[string]drives.Transport{"/dev/sda": transport})
		opts.Standby = func(string) error {
			t.Errorf("hdparm -y must not be sent to a %s drive", transport)
			return nil
		}
		w := doPost(t, buildServer(opts).Handler(), "/sleep?device=/dev/sda")
		if w.Code != http.StatusConflict {
			t.Errorf("%s: status = %d, want 409", transport, w.Code)
		}
	}
}
