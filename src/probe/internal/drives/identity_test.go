package drives

import (
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var discard = slog.New(slog.NewTextHandler(io.Discard, nil))

type fakeInventory struct {
	mu    sync.Mutex
	calls int
	info  DiskInfo
	err   error
}

func (f *fakeInventory) read(device string) (DiskInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	info := f.info
	info.Device = device
	return info, f.err
}

func (f *fakeInventory) set(info DiskInfo) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.info = info
}

func (f *fakeInventory) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

var acme = DiskInfo{Model: "ACME HDD4000A", Serial: "SERIAL123"}

// newSyncCache runs reads inline, so each Identity call returns what its read found.
func newSyncCache(read InventoryFn) (*identityCache, *time.Time) {
	clock := time.Unix(1_800_000_000, 0)
	cache := newIdentityCache(read, func(f func()) { f() }, discard)
	cache.now = func() time.Time { return clock }
	return cache, &clock
}

func TestIdentity_ReadsOnceNotPerTick(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	cache, clock := newSyncCache(smartctl.read)
	for tick := 0; tick < 100; tick++ {
		got := cache.Identity("/dev/sda", "SERIAL123", true)
		if got.Serial != "SERIAL123" || got.Model != "ACME HDD4000A" || got.Device != "/dev/sda" {
			t.Fatalf("tick %d: %+v", tick, got)
		}
		*clock = clock.Add(30 * time.Second)
	}
	if n := smartctl.count(); n != 1 {
		t.Errorf("smartctl --info ran %d times over 100 ticks, want 1", n)
	}
}

// Only a 0xff tick may carry an IDENTIFY: not first sight in any other state,
// not a no-serial retry in EPC idle, not UNREADABLE, UNKNOWN or standby.
func TestIdentity_NeverReadsUnlessActive(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	cache, clock := newSyncCache(smartctl.read)
	for tick := 0; tick < 50; tick++ {
		if got := cache.Identity("/dev/sda", "SERIAL123", false); got.Serial != "" {
			t.Fatalf("tick %d: %+v, want no identity before a 0xff tick", tick, got)
		}
		*clock = clock.Add(time.Hour)
	}
	if n := smartctl.count(); n != 0 {
		t.Fatalf("read %d times without a 0xff tick", n)
	}
	if got := cache.Identity("/dev/sda", "SERIAL123", true); got.Serial != "SERIAL123" {
		t.Errorf("first 0xff tick = %+v, want the identity read", got)
	}
}

func TestIdentity_RefreshesDailyOnlyWhenActive(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	cache, clock := newSyncCache(smartctl.read)
	cache.Identity("/dev/sda", "", true)

	*clock = clock.Add(identityRefresh - time.Second)
	cache.Identity("/dev/sda", "", true)
	if n := smartctl.count(); n != 1 {
		t.Fatalf("refreshed early: %d reads", n)
	}
	*clock = clock.Add(time.Hour)
	cache.Identity("/dev/sda", "", false)
	if n := smartctl.count(); n != 1 {
		t.Fatalf("refreshed a drive not reading 0xff: %d reads", n)
	}
	cache.Identity("/dev/sda", "", true)
	if n := smartctl.count(); n != 2 {
		t.Errorf("reads = %d, want the daily refresh on a 0xff tick", n)
	}
}

func TestIdentity_NoSerialBacksOffExponentially(t *testing.T) {
	smartctl := &fakeInventory{}
	cache, clock := newSyncCache(smartctl.read)
	readsAfter := func(d time.Duration) int {
		*clock = clock.Add(d)
		cache.Identity("/dev/sda", "", true)
		return smartctl.count()
	}
	if n := readsAfter(0); n != 1 {
		t.Fatalf("first sight: %d reads", n)
	}
	want := 1
	for _, gap := range []time.Duration{5 * time.Minute, 10 * time.Minute, 20 * time.Minute, 40 * time.Minute} {
		if n := readsAfter(gap - time.Second); n != want {
			t.Fatalf("retried before %v: %d reads", gap, n)
		}
		want++
		if n := readsAfter(time.Second); n != want {
			t.Fatalf("no retry after %v: %d reads, want %d", gap, n, want)
		}
	}
	entry := cache.byDevice["/dev/sda"]
	for range 20 {
		*clock = clock.Add(entry.backoff)
		cache.Identity("/dev/sda", "", true)
	}
	if entry.backoff != identityRefresh {
		t.Errorf("backoff = %v, want it capped at %v", entry.backoff, identityRefresh)
	}
	smartctl.set(acme)
	*clock = clock.Add(identityRefresh)
	if got := cache.Identity("/dev/sda", "", true); got.Serial != "SERIAL123" || entry.backoff != 0 {
		t.Errorf("after a good read: %+v, backoff %v; want the identity and the backoff reset", got, entry.backoff)
	}
}

func TestIdentity_DiscoverySerialChangeIsASwap(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	cache, _ := newSyncCache(smartctl.read)
	cache.Identity("/dev/sda", "SERIAL123", true)

	// The replacement is asleep: the old drive's identity must not stand in for it.
	smartctl.set(DiskInfo{Model: "ACME HDD8000B", Serial: "SERIAL456"})
	if got := cache.Identity("/dev/sda", "SERIAL456", false); got.Serial != "" || smartctl.count() != 1 {
		t.Errorf("after a swap, asleep: %+v with %d reads, want no identity and no read", got, smartctl.count())
	}
	if got := cache.Identity("/dev/sda", "SERIAL456", true); got.Serial != "SERIAL456" {
		t.Errorf("awake replacement = %+v", got)
	}
}

// A discovery answer arriving after first sight, or going missing, is not a swap.
func TestIdentity_DiscoverySerialAppearingIsNotASwap(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	cache, _ := newSyncCache(smartctl.read)
	cache.Identity("/dev/sda", "", true)
	cache.Identity("/dev/sda", "SERIAL123", true)
	if got := cache.Identity("/dev/sda", "", true); got.Serial != "SERIAL123" || smartctl.count() != 1 {
		t.Errorf("%+v after %d reads, want the identity kept and 1 read", got, smartctl.count())
	}
}

// Stale discovery cannot see a swap; the next read that happens can.
func TestIdentity_ReadFindingANewSerialIsASwap(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	cache, clock := newSyncCache(smartctl.read)
	cache.Identity("/dev/sda", "SERIAL123", true)
	generation := cache.byDevice["/dev/sda"].generation

	smartctl.set(DiskInfo{Model: "ACME HDD8000B", Serial: "SERIAL456"})
	*clock = clock.Add(identityRefresh)
	if got := cache.Identity("/dev/sda", "SERIAL123", true); got.Serial != "SERIAL456" {
		t.Fatalf("stale discovery: %+v, want the read's new identity", got)
	}
	if cache.byDevice["/dev/sda"].generation == generation {
		t.Error("a read finding a different serial must move the generation")
	}
	// Discovery catching up to what the read already found is not another swap.
	if got := cache.Identity("/dev/sda", "SERIAL456", false); got.Serial != "SERIAL456" {
		t.Errorf("discovery catching up = %+v, want the identity kept", got)
	}
}

func TestIdentity_EmptyRefreshKeepsKnownIdentity(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	cache, clock := newSyncCache(smartctl.read)
	cache.Identity("/dev/sda", "", true)
	*clock = clock.Add(identityRefresh)
	smartctl.set(DiskInfo{})
	if got := cache.Identity("/dev/sda", "", true); got.Serial != "SERIAL123" {
		t.Errorf("after an empty refresh: %+v, want the known identity kept", got)
	}
	if n := smartctl.count(); n != 2 {
		t.Errorf("reads = %d, want 2", n)
	}
	cache.Identity("/dev/sda", "", true)
	if n := smartctl.count(); n != 2 {
		t.Errorf("reads = %d, want the failed refresh backed off", n)
	}
}

func TestIdentity_RetainEvictsDevicesMissingFromATick(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	cache, _ := newSyncCache(smartctl.read)
	cache.Identity("/dev/sda", "", true)
	cache.Identity("/dev/sdb", "", true)
	cache.Retain([]string{"/dev/sdb"})
	if _, found := cache.byDevice["/dev/sda"]; found {
		t.Error("/dev/sda survived a tick it was missing from")
	}
	if got := cache.Identity("/dev/sda", "", false); got.Serial != "" {
		t.Errorf("an evicted device came back with %+v, want it read as new", got)
	}
}

// gatedInventory holds every read until release, so a test can act mid-read.
type gatedInventory struct {
	fakeInventory
	started chan struct{}
	release chan struct{}
}

func (g *gatedInventory) read(device string) (DiskInfo, error) {
	g.started <- struct{}{}
	<-g.release
	return g.fakeInventory.read(device)
}

func TestIdentity_ReadRunsOffTheCallersPath(t *testing.T) {
	smartctl := &gatedInventory{fakeInventory: fakeInventory{info: acme}, started: make(chan struct{}, 1), release: make(chan struct{})}
	cache := newIdentityCache(smartctl.read, func(f func()) { go f() }, discard)

	if got := cache.Identity("/dev/sda", "", true); got.Serial != "" {
		t.Fatalf("first call = %+v, want the cache's empty answer while the read runs", got)
	}
	<-smartctl.started
	close(smartctl.release)
	deadline := time.Now().Add(time.Second)
	for cache.Identity("/dev/sda", "", true).Serial == "" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if got := cache.Identity("/dev/sda", "", true); got.Serial != "SERIAL123" {
		t.Errorf("after the read: %+v", got)
	}
}

func TestIdentity_ConcurrentCallsShareOneRead(t *testing.T) {
	var reads atomic.Int32
	release := make(chan struct{})
	cache := newIdentityCache(func(device string) (DiskInfo, error) {
		reads.Add(1)
		<-release
		return DiskInfo{Device: device, Model: acme.Model, Serial: acme.Serial}, nil
	}, func(f func()) { go f() }, discard)

	var wg sync.WaitGroup
	for range 32 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cache.Identity("/dev/sda", "SERIAL123", true)
		}()
	}
	wg.Wait()
	close(release)
	deadline := time.Now().Add(time.Second)
	for cache.Identity("/dev/sda", "SERIAL123", true).Serial == "" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if n := reads.Load(); n != 1 {
		t.Errorf("%d reads for 32 concurrent calls, want 1", n)
	}
}

// A swap mid-read discards the old drive's answer without starting a second read.
func TestIdentity_SwapMidReadDiscardsTheOldAnswer(t *testing.T) {
	smartctl := &gatedInventory{fakeInventory: fakeInventory{info: acme}, started: make(chan struct{}, 2), release: make(chan struct{})}
	cache := newIdentityCache(smartctl.read, func(f func()) { go f() }, discard)

	cache.Identity("/dev/sda", "SERIAL123", true)
	<-smartctl.started
	if got := cache.Identity("/dev/sda", "SERIAL456", true); got.Serial != "" {
		t.Errorf("mid-read swap = %+v, want no identity", got)
	}
	select {
	case <-smartctl.started:
		t.Fatal("a second smartctl started while the first was still running")
	case <-time.After(20 * time.Millisecond):
	}
	close(smartctl.release)
	deadline := time.Now().Add(time.Second)
	for smartctl.count() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	time.Sleep(10 * time.Millisecond)
	cache.mu.Lock()
	got, inflight := cache.byDevice["/dev/sda"].info, cache.byDevice["/dev/sda"].inflight
	cache.mu.Unlock()
	if got.Serial != "" || inflight {
		t.Errorf("after the stale read returned: %+v (inflight %v), want it discarded", got, inflight)
	}
}
