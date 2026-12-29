package server

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/discovery"
	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

func leaf(device, state string, class zfs.Class, rotational bool) zfs.Vdev {
	return zfs.Vdev{Device: device, State: state, Class: class, Rotational: &rotational}
}

func statusOf(vdevs ...zfs.Vdev) func(context.Context, string) (zfs.PoolStatus, error) {
	return func(_ context.Context, pool string) (zfs.PoolStatus, error) {
		return zfs.PoolStatus{Name: pool, Health: "ONLINE", Vdevs: vdevs}, nil
	}
}

func hdds(devices ...string) func(context.Context, string) (zfs.PoolStatus, error) {
	vdevs := make([]zfs.Vdev, len(devices))
	for i, device := range devices {
		vdevs[i] = leaf(device, "ONLINE", zfs.ClassData, true)
	}
	return statusOf(vdevs...)
}

func TestPoolAwake_OnlyWhenEveryDriveReadsFullyAwake(t *testing.T) {
	for count, want := range map[byte]bool{
		0xff: true, 0x00: false, 0x01: false, 0x80: false, 0x81: false, 0x82: false, 0x83: false, 0x42: false,
	} {
		opts := defaultOpts()
		opts.Pools = poolsOf("/dev/sda", "/dev/sdb")
		opts.PoolStatus = hdds("/dev/sda1", "/dev/sdb1")
		opts.ATA = testATA(replyBy(func(device string) byte {
			if device == "/dev/sdb" {
				return count
			}
			return 0xff
		}), sn001)
		srv := buildServer(opts)
		doGet(t, srv.Handler(), "/drives")
		if got := srv.PoolAwake("tank"); got != want {
			t.Errorf("one drive at 0x%02x: PoolAwake = %v, want %v", count, got, want)
		}
	}
}

func TestPoolAwake_UnknownPowerStateIsNotAwake(t *testing.T) {
	cases := map[string]struct {
		configure func(*Config)
		request   string
	}{
		"never polled":   {func(*Config) {}, ""},
		"unreadable":     {func(c *Config) { c.ATA = testATA(refuse, sn001) }, "/drives"},
		"scsi":           {func(c *Config) { c.Transport = func(string) drives.Transport { return drives.TransportSCSI } }, "/drives"},
		"switched off":   {func(*Config) {}, "/drives?exclude_pools=tank"},
		"not in /drives": {func(c *Config) { c.PoolStatus = hdds("/dev/sda1", "/dev/sdb1") }, "/drives"},
		"rotation unknown": {func(c *Config) {
			c.PoolStatus = statusOf(leaf("/dev/sda1", "ONLINE", zfs.ClassData, true), zfs.Vdev{Device: "/dev/sdb1", State: "ONLINE"})
		}, "/drives"},
		"no members listed": {func(c *Config) { c.PoolStatus = statusOf() }, "/drives"},
		"status unreadable": {func(c *Config) {
			c.PoolStatus = func(context.Context, string) (zfs.PoolStatus, error) { return zfs.PoolStatus{}, errors.New("boom") }
		}, "/drives"},
	}
	for name, tc := range cases {
		opts := defaultOpts()
		opts.Pools = poolsOf("/dev/sda")
		opts.PoolStatus = hdds("/dev/sda1")
		tc.configure(&opts)
		srv := buildServer(opts)
		if tc.request != "" {
			doGet(t, srv.Handler(), tc.request)
		}
		if srv.PoolAwake("tank") {
			t.Errorf("%s: PoolAwake = true, want false", name)
		}
	}
}

func refuse(string) (drives.SGIOResult, error) {
	return drives.SGIOResult{}, drives.ErrPassThroughDenied
}

func TestPoolAwake_IgnoresDrivesTheReadCannotReach(t *testing.T) {
	asleepExceptSda := replyBy(func(device string) byte {
		if device == "/dev/sda" {
			return 0xff
		}
		return 0x00
	})
	cases := map[string]struct {
		vdevs []zfs.Vdev
		want  bool
	}{
		"ssd pool":              {[]zfs.Vdev{leaf("/dev/nvme0n1p1", "ONLINE", zfs.ClassData, false)}, true},
		"ssd log and special":   {[]zfs.Vdev{leaf("/dev/sda1", "ONLINE", zfs.ClassData, true), leaf("/dev/sdc1", "ONLINE", zfs.ClassLog, false), leaf("/dev/sdd1", "ONLINE", zfs.ClassSpecial, false)}, true},
		"offlined member":       {[]zfs.Vdev{leaf("/dev/sda1", "ONLINE", zfs.ClassData, true), leaf("/dev/sdb1", "OFFLINE", zfs.ClassData, true)}, true},
		"degraded member":       {[]zfs.Vdev{leaf("/dev/sda1", "ONLINE", zfs.ClassData, true), leaf("/dev/sdb1", "DEGRADED", zfs.ClassData, true)}, false},
		"sleeping hdd cache":    {[]zfs.Vdev{leaf("/dev/sda1", "ONLINE", zfs.ClassData, true), leaf("/dev/sdb1", "ONLINE", zfs.ClassCache, true)}, false},
		"sleeping hdd, ssd log": {[]zfs.Vdev{leaf("/dev/sdb1", "ONLINE", zfs.ClassData, true), leaf("/dev/sdc1", "ONLINE", zfs.ClassLog, false)}, false},
	}
	for name, tc := range cases {
		opts := defaultOpts()
		opts.Pools = poolsOf("/dev/sda", "/dev/sdb")
		opts.ATA = testATA(asleepExceptSda, sn001)
		opts.PoolStatus = statusOf(tc.vdevs...)
		srv := buildServer(opts)
		doGet(t, srv.Handler(), "/drives")
		if got := srv.PoolAwake("tank"); got != tc.want {
			t.Errorf("%s: PoolAwake = %v, want %v", name, got, tc.want)
		}
	}
}

func TestPoolAwake_ReadingExpires(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		opts := defaultOpts()
		opts.Pools = poolsOf("/dev/sda")
		opts.PoolStatus = hdds("/dev/sda1")
		srv := buildServer(opts)
		doGet(t, srv.Handler(), "/drives")
		time.Sleep(awakeReadingMaxAge)
		if !srv.PoolAwake("tank") {
			t.Error("PoolAwake = false within the reading's age limit")
		}
		time.Sleep(time.Second)
		if srv.PoolAwake("tank") {
			t.Error("PoolAwake = true on a reading past its age limit")
		}
	})
}

func TestPoolAwake_NotAfterStandbyWasRequested(t *testing.T) {
	opts := defaultOpts()
	opts.Pools = poolsOf("/dev/sda")
	opts.PoolStatus = hdds("/dev/sda1")
	srv := buildServer(opts)
	doGet(t, srv.Handler(), "/drives")
	doPost(t, srv.Handler(), "/sleep?device=/dev/sda")
	if srv.PoolAwake("tank") {
		t.Error("PoolAwake = true on a reading from before the drive was put in standby")
	}
}

func assertAwake(t *testing.T, srv *Server, when string, want bool) {
	t.Helper()
	if got := srv.PoolAwake("tank"); got != want {
		t.Errorf("%s: PoolAwake = %v, want %v", when, got, want)
	}
	if got := srv.EveryPoolAwake(); got != want {
		t.Errorf("%s: EveryPoolAwake = %v, want %v", when, got, want)
	}
}

func TestAwake_NotOnAPollDuringStandby(t *testing.T) {
	for name, result := range map[string]error{"standby succeeds": nil, "standby fails": errors.New("boom")} {
		opts, counts := countingOpts(always(0xff), "/dev/sda")
		opts.PoolNames = func() []string { return []string{"tank"} }
		opts.PoolStatus = hdds("/dev/sda1")
		var srv *Server
		opts.Standby = func(string) error {
			doGet(t, srv.Handler(), "/drives")
			assertAwake(t, srv, name+", still running", false)
			return result
		}
		srv = buildServer(opts)
		doPost(t, srv.Handler(), "/sleep?device=/dev/sda")
		assertAwake(t, srv, name+", returned", false)
		if got := counts.powerMode.Load(); got != 1 {
			t.Errorf("%s: %d power reads, want only the poll's own", name, got)
		}
		doGet(t, srv.Handler(), "/drives")
		assertAwake(t, srv, name+", polled again", true)
	}
}

// The power read is shared, so a poll that starts after standby can still be
// answered by a command sent before it.
func TestAwake_NotOnAPowerReadSentBeforeStandbyThatFinishesLate(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		opts := defaultOpts()
		opts.Pools = poolsOf("/dev/sda")
		opts.PoolNames = func() []string { return []string{"tank"} }
		opts.PoolStatus = hdds("/dev/sda1")
		opts.ATA = testATA(func(device string) (drives.SGIOResult, error) {
			<-release
			return reply(0xff)(device)
		}, sn001)
		srv := buildServer(opts)
		poll := func() { doGet(t, srv.Handler(), "/drives") }

		go poll()
		synctest.Wait()
		time.Sleep(time.Second)
		doPost(t, srv.Handler(), "/sleep?device=/dev/sda")
		time.Sleep(time.Second)
		go poll()
		synctest.Wait()
		close(release)
		synctest.Wait()
		assertAwake(t, srv, "both polls answered by the earlier command", false)

		poll()
		assertAwake(t, srv, "polled again", true)
	})
}

func TestEveryPoolAwake_OneSleepingOrUnknownDriveInAnyPoolHoldsItBack(t *testing.T) {
	pool2 := func(state byte) func(string) byte {
		return func(device string) byte {
			if device == "/dev/sdb" {
				return state
			}
			return 0xff
		}
	}
	cases := map[string]struct {
		state   byte
		request string
		pool2   zfs.Vdev
		want    bool
	}{
		"both awake":          {0xff, "/drives", leaf("/dev/sdb1", "ONLINE", zfs.ClassData, true), true},
		"the other asleep":    {0x00, "/drives", leaf("/dev/sdb1", "ONLINE", zfs.ClassData, true), false},
		"the other idle":      {0x81, "/drives", leaf("/dev/sdb1", "ONLINE", zfs.ClassData, true), false},
		"the other unknown":   {0xff, "/drives", leaf("/dev/sdc1", "ONLINE", zfs.ClassData, true), false},
		"switched off":        {0xff, "/drives?exclude_pools=pool2", leaf("/dev/sdb1", "ONLINE", zfs.ClassData, true), false},
		"switched off, flash": {0xff, "/drives?exclude_pools=pool2", leaf("/dev/nvme0n1p1", "ONLINE", zfs.ClassData, false), true},
	}
	for name, tc := range cases {
		opts := defaultOpts()
		opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "tank", "/dev/sdb": "pool2"} }
		opts.PoolNames = func() []string { return []string{"tank", "pool2"} }
		opts.ATA = testATA(replyBy(pool2(tc.state)), sn001)
		opts.PoolStatus = func(ctx context.Context, pool string) (zfs.PoolStatus, error) {
			if pool == "pool2" {
				return statusOf(tc.pool2)(ctx, pool)
			}
			return hdds("/dev/sda1")(ctx, pool)
		}
		srv := buildServer(opts)
		doGet(t, srv.Handler(), tc.request)
		if got := srv.EveryPoolAwake(); got != tc.want {
			t.Errorf("%s: EveryPoolAwake = %v, want %v", name, got, tc.want)
		}
	}
}

func TestEveryPoolAwake_SSDOnlyNeedsNoReading(t *testing.T) {
	opts := defaultOpts()
	opts.PoolNames = func() []string { return []string{"tank", "pool2"} }
	opts.PoolStatus = statusOf(leaf("/dev/nvme0n1p1", "ONLINE", zfs.ClassData, false))
	if !buildServer(opts).EveryPoolAwake() {
		t.Error("EveryPoolAwake = false with no hard drive in any pool")
	}
}

func TestEveryPoolAwake_BootDiskIsNotWaitedFor(t *testing.T) {
	for _, boot := range []string{"boot-pool", "freenas-boot"} {
		opts := defaultOpts()
		opts.Pools = poolsOf("/dev/sda")
		opts.PoolNames = func() []string { return []string{boot, "tank"} }
		opts.PoolStatus = func(ctx context.Context, pool string) (zfs.PoolStatus, error) {
			if pool == boot {
				return hdds("/dev/sdz3")(ctx, pool)
			}
			return hdds("/dev/sda1")(ctx, pool)
		}
		srv := buildServer(opts)
		if srv.EveryPoolAwake() {
			t.Errorf("%s: EveryPoolAwake = true before tank was read", boot)
		}
		doGet(t, srv.Handler(), "/drives")
		if !srv.EveryPoolAwake() {
			t.Errorf("%s: EveryPoolAwake = false with only the boot disk unread", boot)
		}
	}
}

func TestEveryPoolAwake_NoPoolsIsDiscoveryPending(t *testing.T) {
	opts := defaultOpts()
	opts.PoolNames = func() []string { return nil }
	if buildServer(opts).EveryPoolAwake() {
		t.Error("EveryPoolAwake = true before any pool is known")
	}
}

func TestEveryPoolAwake_WaitsForACurrentPoolList(t *testing.T) {
	member := func(name, pool string) platform.Disk { return platform.Disk{DevName: name, Pool: &pool} }
	disks, queryErr := []platform.Disk{member("sda", "tank")}, error(nil)
	discovered := discovery.New(discovery.Options{
		Disks:   func(context.Context) ([]platform.Disk, error) { return disks, queryErr },
		Aliases: func() (map[string]string, error) { return nil, nil },
		Log:     discardLog,
	})
	sdb := byte(0x00)
	opts := defaultOpts()
	opts.Pools, opts.PoolNames = discovered.Pools, discovered.Names
	opts.ATA = testATA(replyBy(func(device string) byte {
		if device == "/dev/sdb" {
			return sdb
		}
		return 0xff
	}), sn001)
	opts.PoolStatus = func(ctx context.Context, pool string) (zfs.PoolStatus, error) {
		if pool == "pool2" {
			return hdds("/dev/sdb1")(ctx, pool)
		}
		return hdds("/dev/sda1")(ctx, pool)
	}
	srv := buildServer(opts)
	srv.SetDiscovery(func() DiscoveryStatus { return DiscoveryStatus{Stale: discovered.Status().Stale} })
	refreshAndPoll := func(when string, want bool) {
		t.Helper()
		if err := discovered.Refresh(t.Context()); !errors.Is(err, queryErr) {
			t.Fatalf("%s: Refresh = %v, want %v", when, err, queryErr)
		}
		doGet(t, srv.Handler(), "/drives")
		if got := srv.EveryPoolAwake(); got != want {
			t.Errorf("%s: EveryPoolAwake = %v, want %v", when, got, want)
		}
		if !srv.PoolAwake("tank") {
			t.Errorf("%s: PoolAwake(tank) = false, want it to rest on its own drives alone", when)
		}
	}

	refreshAndPoll("current", true)
	disks, queryErr = append(disks, member("sdb", "pool2")), errors.New("boom")
	refreshAndPoll("disk.query failed", false)
	queryErr = nil
	refreshAndPoll("recovered, new pool asleep", false)
	sdb = 0xff
	refreshAndPoll("recovered, new pool awake", true)
}

// Longer than PoolAwake's, so a sweep runs on to the next poll, and still an end
// to it when polling stops.
func TestEveryPoolAwake_ReadingLastsPastOnePollAndExpires(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		opts := defaultOpts()
		opts.Pools = poolsOf("/dev/sda")
		opts.PoolNames = func() []string { return []string{"tank"} }
		opts.PoolStatus = hdds("/dev/sda1")
		srv := buildServer(opts)
		doGet(t, srv.Handler(), "/drives")
		time.Sleep(35 * time.Second)
		if !srv.EveryPoolAwake() {
			t.Error("EveryPoolAwake = false one default poll after the reading")
		}
		time.Sleep(26 * time.Second)
		if srv.EveryPoolAwake() {
			t.Error("EveryPoolAwake = true on a reading over a minute old")
		}
	})
}
