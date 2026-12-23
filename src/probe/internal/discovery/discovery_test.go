package discovery

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/platform"
)

func testLog() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

func disk(name, pool string) platform.Disk {
	if pool == "" {
		return platform.Disk{DevName: name}
	}
	return platform.Disk{DevName: name, Pool: &pool}
}

func awaitDiscovered(src *Source, timeout time.Duration) bool {
	select {
	case <-src.Discovered():
		return true
	case <-time.After(timeout):
		return false
	}
}

func newTestSource(t *testing.T, disks func(context.Context) ([]platform.Disk, error)) *Source {
	t.Helper()
	return New(Options{
		Disks:   disks,
		Aliases: func() (map[string]string, error) { return map[string]string{}, nil },
		Log:     testLog(),
	})
}

func TestRefresh_PublishesMembership(t *testing.T) {
	src := newTestSource(t, func(context.Context) ([]platform.Disk, error) {
		return []platform.Disk{disk("sda", "pool1"), disk("sdb", "pool1"), disk("sdk", "")}, nil
	})

	if err := src.Refresh(context.Background()); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	if got := src.Pools()["/dev/sda"]; got != "pool1" {
		t.Errorf("pools[/dev/sda] = %q, want pool1", got)
	}
	if names := src.Names(); len(names) != 1 || names[0] != "pool1" {
		t.Errorf("Names() = %v, want [pool1]", names)
	}
	if pools := src.Pools(); len(pools) != 2 {
		t.Errorf("Pools() = %v, want the two members only", pools)
	}
	if status := src.Status(); status.Stale || status.LastRefresh.IsZero() {
		t.Errorf("status = %+v, want fresh with a timestamp", status)
	}
}

func TestRefresh_PublishesIdentity(t *testing.T) {
	src := newTestSource(t, func(context.Context) ([]platform.Disk, error) {
		member := disk("sda", "pool1")
		member.Serial, member.Model = "SERIAL123", "MODEL_X"
		return []platform.Disk{member, disk("sdb", "pool1")}, nil
	})
	if err := src.Refresh(context.Background()); err != nil {
		t.Fatalf("Refresh: %v", err)
	}
	if got := src.Identity()["/dev/sda"]; got.Serial != "SERIAL123" || got.Model != "MODEL_X" {
		t.Errorf("identity[/dev/sda] = %+v, want SERIAL123 / MODEL_X", got)
	}
	if got, found := src.Identity()["/dev/sdb"]; found {
		t.Errorf("identity[/dev/sdb] = %+v, want absent", got)
	}
}

// middlewared restarts on every system update. Blanking discovery for it would
// drop every drive the app knows (#231).
func TestRefresh_FailureKeepsLastKnownGood(t *testing.T) {
	fail := false
	src := newTestSource(t, func(context.Context) ([]platform.Disk, error) {
		if fail {
			return nil, errors.New("middlewared unreachable")
		}
		return []platform.Disk{disk("sda", "pool1")}, nil
	})

	if err := src.Refresh(context.Background()); err != nil {
		t.Fatalf("first Refresh: %v", err)
	}
	fail = true
	if err := src.Refresh(context.Background()); err == nil {
		t.Fatal("Refresh returned nil on a failing disk.query")
	}

	if got := src.Pools()["/dev/sda"]; got != "pool1" {
		t.Errorf("pools[/dev/sda] = %q after a failed refresh, want the last good value", got)
	}
	status := src.Status()
	if !status.Stale || status.Error == "" {
		t.Errorf("status = %+v, want stale with the reason", status)
	}
}

// A failure before any success has nothing to serve, and must not look like a
// NAS with no pools.
func TestRefresh_FirstFailureIsStaleAndEmpty(t *testing.T) {
	src := newTestSource(t, func(context.Context) ([]platform.Disk, error) {
		return nil, errors.New("not configured")
	})

	if err := src.Refresh(context.Background()); err == nil {
		t.Fatal("want an error")
	}
	if len(src.Pools()) != 0 {
		t.Errorf("pools = %v, want empty", src.Pools())
	}
	if status := src.Status(); !status.Stale || !status.LastRefresh.IsZero() {
		t.Errorf("status = %+v, want stale and never refreshed", status)
	}
	if awaitDiscovered(src, 10*time.Millisecond) {
		t.Error("Discovered closed with no successful refresh")
	}
}

// The whole point of the ticket: a member that appears mid-run is picked up
// without a restart.
func TestRefresh_PicksUpANewMember(t *testing.T) {
	current := []platform.Disk{disk("sda", "pool1")}
	src := newTestSource(t, func(context.Context) ([]platform.Disk, error) {
		return current, nil
	})

	ctx := context.Background()
	if err := src.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	current = append(current, disk("sdb", "pool1"))
	if err := src.Refresh(ctx); err != nil {
		t.Fatal(err)
	}
	if _, found := src.Pools()["/dev/sdb"]; !found {
		t.Error("the new member is missing from the layout")
	}
}

func TestDiscovered_ClosesOnFirstSuccess(t *testing.T) {
	src := newTestSource(t, func(context.Context) ([]platform.Disk, error) {
		return []platform.Disk{disk("sda", "pool1")}, nil
	})

	go func() { _ = src.Refresh(context.Background()) }()
	if !awaitDiscovered(src, 2*time.Second) {
		t.Error("Discovered did not close on a succeeding refresh")
	}
}

// Without extra.pools every member reads as poolless. Accepting that answer
// would replace a working layout with an empty one.
func TestRefresh_ExtraIgnoredKeepsLastKnownGood(t *testing.T) {
	guid := "12345"
	ignored := false
	src := newTestSource(t, func(context.Context) ([]platform.Disk, error) {
		if ignored {
			return []platform.Disk{{DevName: "sda", ZFSGuid: &guid}}, nil
		}
		return []platform.Disk{disk("sda", "pool1")}, nil
	})

	if err := src.Refresh(context.Background()); err != nil {
		t.Fatalf("first Refresh: %v", err)
	}
	ignored = true
	if err := src.Refresh(context.Background()); !errors.Is(err, platform.ErrPoolsExtraIgnored) {
		t.Fatalf("Refresh = %v, want ErrPoolsExtraIgnored", err)
	}
	if got := src.Pools()["/dev/sda"]; got != "pool1" {
		t.Errorf("pools[/dev/sda] = %q, want the last good value", got)
	}
	if !src.Status().Stale {
		t.Error("status not stale after an unusable answer")
	}
}

// zpool names a departed member by partuuid precisely because its link is gone
// (#287), so the refresh after the departure must still resolve it.
func TestRefresh_KeepsAliasesOfDepartedMembers(t *testing.T) {
	snapshots := []map[string]string{
		{"/dev/disk/by-partuuid/aaa": "/dev/sda", "/dev/disk/by-partuuid/bbb": "/dev/sdb"},
		{"/dev/disk/by-partuuid/aaa": "/dev/sdc"},
	}
	src := New(Options{
		Disks: func(context.Context) ([]platform.Disk, error) {
			return []platform.Disk{disk("sda", "pool1")}, nil
		},
		Aliases: func() (map[string]string, error) {
			next := snapshots[0]
			snapshots = snapshots[1:]
			return next, nil
		},
		Log: testLog(),
	})

	for range 2 {
		if err := src.Refresh(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	aliases := src.Aliases()
	if got := aliases["/dev/disk/by-partuuid/bbb"]; got != "/dev/sdb" {
		t.Errorf("departed member's alias = %q, want /dev/sdb kept", got)
	}
	if got := aliases["/dev/disk/by-partuuid/aaa"]; got != "/dev/sdc" {
		t.Errorf("alias = %q, want the fresh /dev/sdc to win", got)
	}
}

// A cold start races the transport: Call fails at once while it is still
// connecting, and retrying only on the steady interval left the probe in
// diagnostic mode with no drives. Found by running against live middlewared.
func TestRun_RetriesFastUntilTheFirstSuccess(t *testing.T) {
	attempts := 0
	src := New(Options{
		Disks: func(context.Context) ([]platform.Disk, error) {
			attempts++
			if attempts < 3 {
				return nil, errors.New("middlewared unreachable")
			}
			return []platform.Disk{disk("sda", "pool1")}, nil
		},
		Aliases:      func() (map[string]string, error) { return map[string]string{}, nil },
		Interval:     time.Hour,
		InitialRetry: 5 * time.Millisecond,
		Log:          testLog(),
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = src.Run(ctx) }()

	// Well inside the steady interval: the point is that it does not wait one.
	if !awaitDiscovered(src, 10*time.Second) {
		t.Fatalf("no successful refresh after %d attempts — a cold start would boot with no drives", attempts)
	}
	if got := src.Pools()["/dev/sda"]; got != "pool1" {
		t.Errorf("pools[/dev/sda] = %q, want pool1", got)
	}
}

func TestCurrentPoolsDistinguishesStaleFromEmpty(t *testing.T) {
	member := disk("sda", "tank")
	member.HDDStandby, member.AdvPowerMgmt = "30", "DISABLED"
	disks := []platform.Disk{member}
	var err error
	src := newTestSource(t, func(context.Context) ([]platform.Disk, error) { return disks, err })
	if _, current := src.CurrentPools(); current {
		t.Fatal("capture received a current topology before discovery")
	}
	if e := src.Refresh(t.Context()); e != nil {
		t.Fatal(e)
	}
	const device = "/dev/sda"
	first, current := src.CurrentPools()
	if !current || first[device] != "tank" || src.HDDStandby()[device] != "30" || src.AdvPowerMgmt()[device] != "DISABLED" {
		t.Fatal("missing topology or power settings")
	}
	disks, err = nil, errors.New("disconnected")
	if src.Refresh(t.Context()) == nil {
		t.Fatal("failed refresh succeeded")
	}
	if pools, current := src.CurrentPools(); current || pools[device] != "tank" {
		t.Errorf("during outage: pools=%v current=%t", pools, current)
	}
	err = nil
	if e := src.Refresh(t.Context()); e != nil {
		t.Fatal(e)
	}
	if pools, current := src.CurrentPools(); !current || len(pools) != 0 || len(src.HDDStandby()) != 0 || len(src.AdvPowerMgmt()) != 0 {
		t.Errorf("after recovery with no members: pools=%v current=%t", pools, current)
	}
	if first[device] != "tank" {
		t.Error("refresh changed a snapshot held by capture")
	}
}
