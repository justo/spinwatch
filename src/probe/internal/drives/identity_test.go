package drives

import (
	"testing"
	"time"
)

type fakeInventory struct {
	calls int
	info  DiskInfo
}

func (f *fakeInventory) read(device string) (DiskInfo, error) {
	f.calls++
	info := f.info
	info.Device = device
	return info, nil
}

func newTestIdentityCache() (*IdentityCache, *time.Time) {
	clock := time.Unix(1_800_000_000, 0)
	cache := NewIdentityCache()
	cache.now = func() time.Time { return clock }
	return cache, &clock
}

func TestIdentityCache_ReadsOnceNotPerTick(t *testing.T) {
	cache, clock := newTestIdentityCache()
	smartctl := &fakeInventory{info: DiskInfo{Model: "ACME HDD4000A", Serial: "SERIAL123"}}
	for tick := 0; tick < 100; tick++ {
		got := cache.Identity("/dev/sda", ActiveOrIdle, "SERIAL123", smartctl.read)
		if got.Serial != "SERIAL123" || got.Model != "ACME HDD4000A" || got.Device != "/dev/sda" {
			t.Fatalf("tick %d: %+v", tick, got)
		}
		*clock = clock.Add(30 * time.Second)
	}
	if smartctl.calls != 1 {
		t.Errorf("smartctl --info ran %d times over 100 ticks, want 1", smartctl.calls)
	}
}

func TestIdentityCache_RefreshesDailyAndOnlyWhenActive(t *testing.T) {
	cache, clock := newTestIdentityCache()
	smartctl := &fakeInventory{info: DiskInfo{Model: "ACME HDD4000A", Serial: "SERIAL123"}}
	cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)

	*clock = clock.Add(identityRefresh - time.Second)
	cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)
	if smartctl.calls != 1 {
		t.Fatalf("refreshed early: %d calls", smartctl.calls)
	}
	*clock = clock.Add(time.Hour)
	for _, state := range []string{"STANDBY", "IDLE_A", "IDLE_B", "IDLE_C", Unreadable, "UNKNOWN 0x42"} {
		cache.Identity("/dev/sda", state, "", smartctl.read)
	}
	if smartctl.calls != 1 {
		t.Fatalf("refreshed a drive that was not fully active: %d calls", smartctl.calls)
	}
	cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)
	if smartctl.calls != 2 {
		t.Errorf("calls = %d, want the daily refresh once the drive reads 0xff", smartctl.calls)
	}
}

// Today's behaviour: --nocheck=standby makes a sleeping drive answer with no
// identity, and that is what is served until the drive is seen awake.
func TestIdentityCache_FirstSeenAsleepIsReadWhenItWakes(t *testing.T) {
	cache, clock := newTestIdentityCache()
	smartctl := &fakeInventory{}
	if got := cache.Identity("/dev/sda", "STANDBY", "SERIAL123", smartctl.read); got.Serial != "" {
		t.Fatalf("asleep: %+v", got)
	}
	for tick := 0; tick < 10; tick++ {
		*clock = clock.Add(30 * time.Second)
		cache.Identity("/dev/sda", "STANDBY", "SERIAL123", smartctl.read)
	}
	if smartctl.calls != 1 {
		t.Fatalf("calls while asleep = %d, want only the first sight", smartctl.calls)
	}

	smartctl.info = DiskInfo{Model: "ACME HDD4000A", Serial: "SERIAL123"}
	if got := cache.Identity("/dev/sda", "IDLE_A", "SERIAL123", smartctl.read); got.Serial != "SERIAL123" {
		t.Errorf("first awake tick = %+v, want the identity read", got)
	}
	if smartctl.calls != 2 {
		t.Errorf("calls = %d, want 2", smartctl.calls)
	}
}

func TestIdentityCache_AwakeReadThatFindsNothingRetriesHourly(t *testing.T) {
	cache, clock := newTestIdentityCache()
	smartctl := &fakeInventory{}
	cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)
	for tick := 0; tick < 100; tick++ {
		*clock = clock.Add(30 * time.Second)
		cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)
	}
	if smartctl.calls != 1 {
		t.Fatalf("calls = %d within the hour, want 1", smartctl.calls)
	}
	*clock = clock.Add(identityRetry)
	cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)
	if smartctl.calls != 2 {
		t.Errorf("calls = %d, want a retry after %v", smartctl.calls, identityRetry)
	}
}

func TestIdentityCache_RereadsWhenDiscoverySerialChanges(t *testing.T) {
	cache, _ := newTestIdentityCache()
	smartctl := &fakeInventory{info: DiskInfo{Model: "ACME HDD4000A", Serial: "SERIAL123"}}
	cache.Identity("/dev/sda", ActiveOrIdle, "SERIAL123", smartctl.read)

	// The replacement is asleep: its identity is not known yet, and the old
	// drive's must not stand in for it.
	smartctl.info = DiskInfo{}
	got := cache.Identity("/dev/sda", "STANDBY", "SERIAL456", smartctl.read)
	if smartctl.calls != 2 || got.Serial != "" {
		t.Errorf("after a swap: %+v with %d calls, want a fresh read and no stale identity", got, smartctl.calls)
	}

	smartctl.info = DiskInfo{Model: "ACME HDD8000B", Serial: "SERIAL456"}
	if got := cache.Identity("/dev/sda", ActiveOrIdle, "SERIAL456", smartctl.read); got.Serial != "SERIAL456" {
		t.Errorf("awake replacement = %+v", got)
	}
}

// A discovery answer arriving after first sight, or going missing, is not a swap.
func TestIdentityCache_DiscoverySerialAppearingIsNotASwap(t *testing.T) {
	cache, _ := newTestIdentityCache()
	smartctl := &fakeInventory{info: DiskInfo{Model: "ACME HDD4000A", Serial: "SERIAL123"}}
	cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)
	cache.Identity("/dev/sda", ActiveOrIdle, "SERIAL123", smartctl.read)
	cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)
	if smartctl.calls != 1 {
		t.Errorf("calls = %d, want 1", smartctl.calls)
	}
}

func TestIdentityCache_EmptyRefreshKeepsKnownIdentity(t *testing.T) {
	cache, clock := newTestIdentityCache()
	smartctl := &fakeInventory{info: DiskInfo{Model: "ACME HDD4000A", Serial: "SERIAL123"}}
	cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read)
	*clock = clock.Add(identityRefresh)
	smartctl.info = DiskInfo{}
	if got := cache.Identity("/dev/sda", ActiveOrIdle, "", smartctl.read); got.Serial != "SERIAL123" {
		t.Errorf("after an empty refresh: %+v, want the known identity kept", got)
	}
	if smartctl.calls != 2 {
		t.Errorf("calls = %d, want 2", smartctl.calls)
	}
}
