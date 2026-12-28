package server

import (
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/platform"
)

type commandCounts struct {
	powerMode atomic.Int32
	identify  map[string]*atomic.Int32
}

// countingOpts answers each drive with count(device) and counts both commands.
func countingOpts(count func(string) byte, devices ...string) (Config, *commandCounts) {
	counts := &commandCounts{identify: map[string]*atomic.Int32{}}
	for _, device := range devices {
		counts.identify[device] = &atomic.Int32{}
	}
	opts := defaultOpts()
	opts.Pools = poolsOf(devices...)
	opts.ATA = testATA(func(device string) (drives.SGIOResult, error) {
		counts.powerMode.Add(1)
		return replyBy(count)(device)
	}, func(device string) (drives.DiskInfo, error) {
		counts.identify[device].Add(1)
		return drives.DiskInfo{Device: device, Model: "ACME HDD4000A", Serial: "SERIAL123"}, nil
	})
	return opts, counts
}

func always(count byte) func(string) byte { return func(string) byte { return count } }

// #407: the IDENTIFY smartctl --info sends restarts some drives' idle timers, so
// an awake ATA drive gets CHECK POWER MODE and nothing else on a tick.
func TestHandleDrives_ATADriveGetsOneCommandPerTick(t *testing.T) {
	opts, counts := countingOpts(always(0xff), "/dev/sda")
	h := buildServer(opts).Handler()
	for tick := 0; tick < 20; tick++ {
		var list []Drive
		mustDecodeJSON(t, doGet(t, h, "/drives"), &list)
		if len(list) != 1 || list[0].Serial != "SERIAL123" || list[0].Model != "ACME HDD4000A" {
			t.Fatalf("tick %d: %+v, want the cached identity on every tick", tick, list)
		}
	}
	if got := counts.powerMode.Load(); got != 20 {
		t.Errorf("CHECK POWER MODE sent %d times over 20 ticks, want 20", got)
	}
	if got := counts.identify["/dev/sda"].Load(); got != 1 {
		t.Errorf("identity read %d times over 20 ticks, want 1 (first 0xff tick)", got)
	}
}

func TestHandleDrives_NoIdentifyOutsideActive(t *testing.T) {
	for _, count := range []byte{0x81, 0x82, 0x83, 0x00, 0x42} {
		opts, counts := countingOpts(always(count), "/dev/sda")
		h := buildServer(opts).Handler()
		for range 5 {
			doGet(t, h, "/drives")
		}
		if got := counts.identify["/dev/sda"].Load(); got != 0 {
			t.Errorf("0x%02x: identity read %d times, want 0", count, got)
		}
	}
}

// #618: a drive resting in EPC idle or standby is sent no IDENTIFY, so disk.query
// is what tells core which drive the kernel name means after a reboot.
func TestHandleDrives_PlatformSerialUntilSmartctlNamesTheDrive(t *testing.T) {
	var count atomic.Int32
	opts, counts := countingOpts(func(string) byte { return byte(count.Load()) }, "/dev/sda")
	opts.Identity = func() map[string]platform.DiskIdentity {
		return map[string]platform.DiskIdentity{"/dev/sda": {Model: "ACME_HDD4000A", Serial: "SERIAL123"}}
	}
	h := buildServer(opts).Handler()
	for _, power := range []int32{0x81, 0x82, 0x83, 0x00, 0x42} {
		count.Store(power)
		body := doGet(t, h, "/drives").Body.String()
		if !strings.Contains(body, `"model":"","serial":"","platform_serial":"SERIAL123"`) {
			t.Errorf("0x%02x: body = %s, want disk.query's serial apart from smartctl's empty one", power, body)
		}
	}
	if got := counts.identify["/dev/sda"].Load(); got != 0 {
		t.Errorf("identity read %d times outside 0xff, want 0", got)
	}
	count.Store(0xff)
	if body := doGet(t, h, "/drives").Body.String(); strings.Contains(body, "platform_serial") || !strings.Contains(body, `"serial":"SERIAL123"`) {
		t.Errorf("body = %s, want smartctl's serial alone once it is read", body)
	}
}

// A USB hub can report one serial for every bay (middleware's DiskEntry.identifier).
func TestHandleDrives_SharedPlatformSerialNamesNoDrive(t *testing.T) {
	opts, _ := countingOpts(always(0x81), "/dev/sda", "/dev/sdb")
	opts.Identity = func() map[string]platform.DiskIdentity {
		return map[string]platform.DiskIdentity{"/dev/sda": {Serial: "HUB123"}, "/dev/sdb": {Serial: "HUB123"}}
	}
	if body := doGet(t, buildServer(opts).Handler(), "/drives").Body.String(); strings.Contains(body, "HUB123") {
		t.Errorf("body = %s, want a serial two disks share withheld", body)
	}
}

func TestHandleDrives_UnreadableDriveIsListedWithoutRegisters(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda")
	opts.ATA = testATA(func(string) (drives.SGIOResult, error) {
		return drives.SGIOResult{}, drives.ErrPassThroughDenied
	}, sn001)
	var list []Drive
	w := doGet(t, buildServer(opts).Handler(), "/drives")
	if strings.Contains(w.Body.String(), "ata_status") || strings.Contains(w.Body.String(), "checked_at") {
		t.Errorf("body = %s, want no registers or timestamp for an unreadable drive", w.Body.String())
	}
	mustDecodeJSON(t, w, &list)
	if len(list) != 1 || list[0].State != drives.Unreadable || list[0].Serial != "" {
		t.Errorf("drives = %+v, want the drive listed UNREADABLE with no identity", list)
	}
}

func TestHandleDrives_ServesRawATAStatus(t *testing.T) {
	opts, _ := countingOpts(always(0x81), "/dev/sda")
	body := doGet(t, buildServer(opts).Handler(), "/drives").Body.String()
	if !strings.Contains(body, `"state":"IDLE_A","ata_status":{"error":0,"count":129,"lba":0,"device":64,"status":80}`) {
		t.Errorf("body = %s, want IDLE_A with its raw registers", body)
	}
}

func TestHandleDrives_SwapUnderSameNameRereadsIdentity(t *testing.T) {
	opts, counts := countingOpts(always(0xff), "/dev/sda")
	var serial atomic.Value
	serial.Store("SERIAL123")
	opts.Identity = func() map[string]platform.DiskIdentity {
		return map[string]platform.DiskIdentity{"/dev/sda": {Serial: serial.Load().(string)}}
	}
	h := buildServer(opts).Handler()
	doGet(t, h, "/drives")
	doGet(t, h, "/drives")
	serial.Store("SERIAL456")
	doGet(t, h, "/drives")
	if got := counts.identify["/dev/sda"].Load(); got != 2 {
		t.Errorf("identity read %d times, want 2: first sight and the swap", got)
	}
}

// A drive missing from a tick is forgotten, so when it comes back it is read as new.
func TestHandleDrives_EvictsDrivesMissingFromATick(t *testing.T) {
	opts, counts := countingOpts(always(0xff), "/dev/sda", "/dev/sdb")
	opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "tank", "/dev/sdb": "pool2"} }
	h := buildServer(opts).Handler()
	doGet(t, h, "/drives")
	doGet(t, h, "/drives?exclude_pools=pool2")
	doGet(t, h, "/drives")
	if got := counts.identify["/dev/sdb"].Load(); got != 2 {
		t.Errorf("sdb identity read %d times, want 2: before and after it was away", got)
	}
	if got := counts.identify["/dev/sda"].Load(); got != 1 {
		t.Errorf("sda identity read %d times, want 1", got)
	}
}

func TestHandleDrives_CheckedAtRequiresRecognizedPowerObservation(t *testing.T) {
	opts, _ := countingOpts(func(device string) byte {
		if device == "/dev/sda" {
			return 0x00
		}
		return 0x42
	}, "/dev/sda", "/dev/sdb")
	before := time.Now().UnixMilli()
	var list []Drive
	mustDecodeJSON(t, doGet(t, buildServer(opts).Handler(), "/drives"), &list)
	byDevice := make(map[string]Drive, len(list))
	for _, drive := range list {
		byDevice[drive.Device] = drive
	}
	standby, unknown := byDevice["/dev/sda"], byDevice["/dev/sdb"]
	if len(list) != 2 || standby.CheckedAt < before || standby.CheckedAt > time.Now().UnixMilli() ||
		unknown.ATAStatus == nil || unknown.CheckedAt != 0 {
		t.Fatalf("power observations = %+v", list)
	}
}
