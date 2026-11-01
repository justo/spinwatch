package server

import (
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/drives"
)

// The value is passed through verbatim; "30" is the shape disk.query returns
// (testdata/midclt/disk-query-hddstandby.json) — a string, not a number.
func TestHandleDrives_ServesConfiguredHDDStandby(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda", "/dev/sdb")
	opts.HDDStandby = func() map[string]string { return map[string]string{"/dev/sda": "30"} }
	h := buildServer(opts).Handler()

	w := doGet(t, h, "/drives")
	var list []Drive
	mustDecodeJSON(t, w, &list)
	got := map[string]string{}
	for _, d := range list {
		got[d.Device] = d.HDDStandby
	}
	if got["/dev/sda"] != "30" {
		t.Errorf("sda hdd_standby = %q, want 30", got["/dev/sda"])
	}
	if got["/dev/sdb"] != "" {
		t.Errorf("sdb hdd_standby = %q, want absent", got["/dev/sdb"])
	}
}

func TestHandleDrives_OmitsUnknownHDDStandby(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda")
	w := doGet(t, buildServer(opts).Handler(), "/drives")
	if strings.Contains(w.Body.String(), "hdd_standby") {
		t.Errorf("body = %s, want no hdd_standby key when unknown", w.Body.String())
	}
}

func TestHandleDrives_ServesConfiguredAdvPowerMgmt(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda", "/dev/sdb")
	opts.AdvPowerMgmt = func() map[string]string { return map[string]string{"/dev/sda": "DISABLED"} }
	w := doGet(t, buildServer(opts).Handler(), "/drives")
	var list []Drive
	mustDecodeJSON(t, w, &list)
	for _, d := range list {
		want := map[string]string{"/dev/sda": "DISABLED"}[d.Device]
		if d.AdvPowerMgmt != want {
			t.Errorf("%s adv_power_mgmt = %q, want %q", d.Device, d.AdvPowerMgmt, want)
		}
	}
}

func TestHandleDrives_ExcludedPoolsAreNotQueried(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = func() map[string]string {
		return map[string]string{"/dev/sda": "tank", "/dev/sdb": "pool2", "/dev/sdc": "boot-pool"}
	}
	opts.Rotational = func(string) bool { return true }
	var queried sync.Map
	opts.State = func(device string) (drives.PowerReading, error) {
		queried.Store(device, true)
		return drives.PowerReading{State: "ACTIVE"}, nil
	}

	w := doGet(t, buildServer(opts).Handler(), "/drives?exclude_pools=pool2,boot-pool")
	var list []Drive
	mustDecodeJSON(t, w, &list)
	if len(list) != 1 || list[0].Device != "/dev/sda" {
		t.Fatalf("drives = %+v, want only /dev/sda", list)
	}
	for _, device := range []string{"/dev/sdb", "/dev/sdc"} {
		if _, ok := queried.Load(device); ok {
			t.Errorf("%s was queried despite its pool being excluded", device)
		}
	}
}

// Every request reports its set, an empty one included: no exclude_pools is
// core switching every pool back on.
func TestHandleDrives_ReportsExcludedPools(t *testing.T) {
	opts := defaultOpts()
	var got []map[string]bool
	opts.ExcludedPools = func(pools map[string]bool) { got = append(got, pools) }
	h := buildServer(opts).Handler()

	doGet(t, h, "/drives?exclude_pools=pool2,boot-pool")
	doGet(t, h, "/drives")
	want := []map[string]bool{{"pool2": true, "boot-pool": true}, {}}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("ExcludedPools calls = %v, want %v", got, want)
	}
}
