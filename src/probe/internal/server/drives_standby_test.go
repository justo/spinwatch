package server

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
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
	opts.ATA = testATA(func(device string) (drives.SGIOResult, error) {
		queried.Store(device, true)
		return reply(0xff)(device)
	}, sn001)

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

func TestHandleDrives_IdleSpareIsInNoPool(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda", "/dev/sdf")
	opts.CachedIdleSpares = func(string) ([]string, time.Time, bool) { return []string{"/dev/sdf1"}, time.Now(), true }
	got := drivePools(t, opts)
	if got["/dev/sda"] != "tank" || got["/dev/sdf"] != "" {
		t.Errorf("pools = %v, want sda in tank and the idle spare sdf in none", got)
	}
}

func TestHandleDrives_CachedSpareKeepsItsNewPool(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = func() map[string]string {
		return map[string]string{"/dev/sda": "tank", "/dev/sdf": "pool2"}
	}
	readAt := time.Now()
	opts.CachedIdleSpares = func(pool string) ([]string, time.Time, bool) {
		if pool == "tank" {
			return []string{"/dev/sdf1"}, readAt, true
		}
		return nil, readAt, true
	}
	if got := drivePools(t, opts); got["/dev/sdf"] != "pool2" {
		t.Errorf("pools = %v, want sdf in pool2", got)
	}
}

func TestHandleDrives_UnreadPoolKeepsDiskQueryMembershipAndReadsInBackground(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sdf")
	opts.CachedIdleSpares = func(string) ([]string, time.Time, bool) { return nil, time.Time{}, false }
	asked := make(chan string, 1)
	opts.PoolStatus = func(_ context.Context, pool string) (zfs.PoolStatus, error) {
		asked <- pool
		return zfs.PoolStatus{}, errors.New("zpool failed")
	}
	if got := drivePools(t, opts); got["/dev/sdf"] != "tank" {
		t.Errorf("pools = %v, want sdf kept in tank", got)
	}
	select {
	case pool := <-asked:
		if pool != "tank" {
			t.Errorf("background read of %q, want tank", pool)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("no background read of the unread pool")
	}
}

func TestHandleDrives_FailedReadKeepsTheLastKnownSpares(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda", "/dev/sdf")
	reads := 0
	opts.CachedIdleSpares = func(string) ([]string, time.Time, bool) {
		reads++
		return []string{"/dev/sdf1"}, time.Now(), reads == 1
	}
	srv := buildServer(opts).Handler()
	for tick := 1; tick <= 2; tick++ {
		var list []Drive
		mustDecodeJSON(t, doGet(t, srv, "/drives"), &list)
		for _, d := range list {
			if d.Device == "/dev/sdf" && d.Pool != "" {
				t.Errorf("tick %d: idle spare in pool %q, want none", tick, d.Pool)
			}
		}
	}
}

func TestHandleDrives_SwitchingAPoolOffKeepsItsIdleSpare(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda", "/dev/sdf")
	opts.CachedIdleSpares = func(string) ([]string, time.Time, bool) { return []string{"/dev/sdf1"}, time.Now(), true }
	var list []Drive
	mustDecodeJSON(t, doGet(t, buildServer(opts).Handler(), "/drives?exclude_pools=tank"), &list)
	if len(list) != 1 || list[0].Device != "/dev/sdf" || list[0].Pool != "" {
		t.Errorf("drives = %+v, want only the idle spare sdf, in no pool", list)
	}
}

func drivePools(t *testing.T, opts Config) map[string]string {
	t.Helper()
	var list []Drive
	mustDecodeJSON(t, doGet(t, buildServer(opts).Handler(), "/drives"), &list)
	got := map[string]string{}
	for _, d := range list {
		got[d.Device] = d.Pool
	}
	return got
}

func TestHandleDrives_AnOldReadNoLongerMarksASpare(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sdf")
	opts.CachedIdleSpares = func(string) ([]string, time.Time, bool) {
		return []string{"/dev/sdf1"}, time.Now().Add(-time.Hour), true
	}
	asked := make(chan string, 1)
	opts.PoolStatus = func(_ context.Context, pool string) (zfs.PoolStatus, error) {
		asked <- pool
		return zfs.PoolStatus{}, nil
	}
	if got := drivePools(t, opts); got["/dev/sdf"] != "tank" {
		t.Errorf("pools = %v, want sdf back on disk.query's pool once the read is stale", got)
	}
	select {
	case <-asked:
	case <-time.After(2 * time.Second):
		t.Fatal("a stale read was not refreshed")
	}
}
