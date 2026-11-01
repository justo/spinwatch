package server

import (
	"strings"
	"sync/atomic"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/platform"
)

type commandCounts struct{ powerMode, identify atomic.Int32 }

func countingOpts(state string) (Config, *commandCounts) {
	counts := &commandCounts{}
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda")
	opts.State = func(string) (drives.PowerReading, error) {
		counts.powerMode.Add(1)
		return drives.PowerReading{State: state, Registers: &drives.ATAStatus{Count: 0xff, Status: 0x50}}, nil
	}
	opts.Inventory = func(device string) (drives.DiskInfo, error) {
		counts.identify.Add(1)
		return drives.DiskInfo{Device: device, Model: "ACME HDD4000A", Serial: "SERIAL123"}, nil
	}
	return opts, counts
}

// #407: the IDENTIFY smartctl --info sends restarts some drives' idle timers, so
// an awake ATA drive gets CHECK POWER MODE and nothing else on a tick.
func TestHandleDrives_ATADriveGetsOneCommandPerTick(t *testing.T) {
	opts, counts := countingOpts(drives.ActiveOrIdle)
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
	if got := counts.identify.Load(); got != 1 {
		t.Errorf("identity read %d times over 20 ticks, want 1 (first sight)", got)
	}
}

func TestHandleDrives_ServesRawATAStatus(t *testing.T) {
	opts, _ := countingOpts(drives.ActiveOrIdle)
	body := doGet(t, buildServer(opts).Handler(), "/drives").Body.String()
	if !strings.Contains(body, `"ata_status":{"error":0,"count":255,"lba":0,"device":0,"status":80}`) {
		t.Errorf("body = %s, want the raw registers", body)
	}
}

func TestHandleDrives_OmitsATAStatusWhenUnread(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda")
	opts.State = func(string) (drives.PowerReading, error) {
		return drives.PowerReading{State: drives.Unreadable}, nil
	}
	if body := doGet(t, buildServer(opts).Handler(), "/drives").Body.String(); strings.Contains(body, "ata_status") {
		t.Errorf("body = %s, want no ata_status for an unreadable drive", body)
	}
}

func TestHandleDrives_SwapUnderSameNameRereadsIdentity(t *testing.T) {
	opts, counts := countingOpts(drives.ActiveOrIdle)
	serial := "SERIAL123"
	opts.Identity = func() map[string]platform.DiskIdentity {
		return map[string]platform.DiskIdentity{"/dev/sda": {Serial: serial}}
	}
	h := buildServer(opts).Handler()
	doGet(t, h, "/drives")
	doGet(t, h, "/drives")
	serial = "SERIAL456"
	doGet(t, h, "/drives")
	if got := counts.identify.Load(); got != 2 {
		t.Errorf("identity read %d times, want 2: first sight and the swap", got)
	}
}
