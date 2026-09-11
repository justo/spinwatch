package drives

import (
	"errors"
	"fmt"
	"testing"
	"time"
)

// newTestCache runs reads synchronously and on a clock the test owns, so the
// scheduling rules below are asserted rather than raced against.
func newTestCache(now *time.Time) *EPCCache {
	c := NewEPCCache(nil)
	c.now = func() time.Time { return *now }
	c.spawn = func(f func()) { f() }
	return c
}

func countingRead(calls *int, timers EPCTimers, err error) EPCTimersFn {
	return func(string) (EPCTimers, error) {
		*calls++
		return timers, err
	}
}

func TestEPCCache_ReadsOnlyWhenSpinning(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	ms := int64(1800000)
	read := countingRead(&calls, EPCTimers{Supported: true, StandbyZ: &EPCTimer{Enabled: true, Ms: ms}}, nil)

	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "STANDBY", DefaultEPCMaxAge, read); ok {
		t.Error("expected no timers for a drive in STANDBY")
	}
	if calls != 0 {
		t.Errorf("read must not be attempted for a sleeping drive, got %d calls", calls)
	}

	// The first spinning poll schedules the read and answers from cache
	// (empty); the next poll serves it.
	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read); ok {
		t.Error("the poll that schedules a read must not wait for it")
	}
	timers, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	if !ok {
		t.Fatal("expected timers once the scheduled read completed")
	}
	if timers.StandbyZ == nil || timers.StandbyZ.Ms != 1800000 {
		t.Errorf("StandbyZ = %+v, want 1800000ms", timers.StandbyZ)
	}
	if calls != 1 {
		t.Errorf("expected exactly one read, got %d", calls)
	}
}

// The read runs off the request path: GET /drives answers from cache on the
// tick that schedules it, and serves the value on a later one.
func TestEPCCache_ReadHappensInBackground(t *testing.T) {
	now := time.Now()
	c := NewEPCCache(nil)
	c.now = func() time.Time { return now }
	release := make(chan struct{})
	done := make(chan struct{})
	c.spawn = func(f func()) {
		go func() {
			<-release
			f()
			close(done)
		}()
	}
	read := func(string) (EPCTimers, error) { return EPCTimers{Supported: true}, nil }

	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read); ok {
		t.Error("TimersFor must not block on the read it schedules")
	}
	close(release)
	<-done

	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read); !ok {
		t.Error("expected the completed background read to be served")
	}
}

// One read in flight per drive, however many polls arrive meanwhile.
func TestEPCCache_OneReadInFlightPerDrive(t *testing.T) {
	now := time.Now()
	c := NewEPCCache(nil)
	c.now = func() time.Time { return now }
	var pending []func()
	c.spawn = func(f func()) { pending = append(pending, f) }
	calls := 0
	read := countingRead(&calls, EPCTimers{Supported: true}, nil)

	for range 5 {
		c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	}
	if len(pending) != 1 {
		t.Errorf("scheduled %d reads while one was in flight, want 1", len(pending))
	}
}

func TestEPCCache_CachesSuccessBySerial(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	read := countingRead(&calls, EPCTimers{Supported: true}, nil)

	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	if _, ok := c.TimersFor("/dev/sdb", "SERIAL1", "STANDBY", DefaultEPCMaxAge, read); !ok {
		t.Error("a renamed device with the same serial must still be served from cache")
	}

	if calls != 1 {
		t.Errorf("expected exactly one read across repeated calls, got %d", calls)
	}
}

// disk.update rewrites these timers while the probe is running, so a reading
// is refreshed once it ages out — and the last known value keeps being served
// in the meantime rather than blinking out.
func TestEPCCache_RefreshesAfterTTL(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	first, second := int64(1000), int64(2000)
	read := func(string) (EPCTimers, error) {
		calls++
		if calls == 1 {
			return EPCTimers{Supported: true, StandbyZ: &EPCTimer{Enabled: true, Ms: first}}, nil
		}
		return EPCTimers{Supported: true, StandbyZ: &EPCTimer{Enabled: true, Ms: second}}, nil
	}

	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	now = now.Add(DefaultEPCMaxAge - time.Minute)
	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read); !ok || calls != 1 {
		t.Errorf("a fresh reading must not be re-read: ok=%v calls=%d", ok, calls)
	}

	now = now.Add(2 * time.Minute)
	timers, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	if !ok {
		t.Fatal("the stale reading must still be served while its refresh runs")
	}
	if calls != 2 {
		t.Errorf("expected a refresh past the TTL, got %d calls", calls)
	}
	if timers, _ = c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read); timers.StandbyZ == nil || timers.StandbyZ.Ms != 2000 {
		t.Errorf("StandbyZMs = %v, want the refreshed 2000", timers.StandbyZ)
	}
}

// A drive that has no scsi_generic handle (NVMe) or output we cannot parse
// will answer the same way forever; GET /drives is polled every tick, so
// asking again is pure cost.
func TestEPCCache_PermanentFailureIsNotRetried(t *testing.T) {
	for _, err := range []error{errNoSGHandle, errEPCUnparsed} {
		t.Run(err.Error(), func(t *testing.T) {
			now := time.Now()
			c := newTestCache(&now)
			calls := 0
			read := countingRead(&calls, EPCTimers{}, fmt.Errorf("wrapped: %w", err))

			for range 3 {
				c.TimersFor("/dev/nvme0n1", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
				now = now.Add(epcRetryCeiling * 10)
			}
			if calls != 1 {
				t.Errorf("expected one attempt for a settled failure, got %d", calls)
			}
		})
	}
}

// A missing host binary, a timeout or a busy drive can clear, so those stay
// retryable — but on a backoff, not once per poll tick.
func TestEPCCache_TransientFailureBacksOff(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	read := countingRead(&calls, EPCTimers{}, errors.New("openSeaChest_PowerControl not found"))

	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	for range 20 { // twenty poll ticks inside the first backoff window
		now = now.Add(time.Second)
		c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	}
	if calls != 1 {
		t.Errorf("expected the backoff to hold the poll path off, got %d calls", calls)
	}

	now = now.Add(epcRetryFloor)
	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	if calls != 2 {
		t.Errorf("expected a retry once the backoff elapsed, got %d calls", calls)
	}

	// …and the window widens rather than staying at the floor.
	now = now.Add(epcRetryFloor)
	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	if calls != 2 {
		t.Errorf("expected the second backoff to be longer than the first, got %d calls", calls)
	}
	now = now.Add(epcRetryCeiling)
	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", DefaultEPCMaxAge, read)
	if calls != 3 {
		t.Errorf("expected a retry after the widened backoff, got %d calls", calls)
	}
}

func TestEPCCache_NoSerialNeverReads(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	read := countingRead(&calls, EPCTimers{}, nil)

	if _, ok := c.TimersFor("/dev/sda", "", "ACTIVE", DefaultEPCMaxAge, read); ok {
		t.Error("expected no timers with an empty serial")
	}
	if calls != 0 {
		t.Error("must not attempt a read with no serial to cache against")
	}
}

// The freshness bound is the caller's, so shortening the configured window must
// retire a reading already older than it — an expiry stamped under the old
// setting would outlive the setting that produced it.
func TestEPCCache_ShorterMaxAgeRetiresAnOlderReading(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	read := func(string) (EPCTimers, error) {
		calls++
		return EPCTimers{Supported: true}, nil
	}

	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", 6*time.Hour, read)
	now = now.Add(time.Hour)
	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", 6*time.Hour, read); !ok || calls != 1 {
		t.Fatalf("still fresh under the old window: ok=%v calls=%d", ok, calls)
	}

	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", 30*time.Minute, read); !ok {
		t.Error("the stale reading must still be served while its refresh runs")
	}
	if calls != 2 {
		t.Errorf("a shorter window must re-read, got %d calls", calls)
	}
}

func TestClampEPCMaxAge(t *testing.T) {
	cases := []struct {
		name string
		in   time.Duration
		want time.Duration
	}{
		{"unset takes the default", 0, DefaultEPCMaxAge},
		{"negative takes the default", -time.Hour, DefaultEPCMaxAge},
		{"below the floor clamps up", time.Second, MinEPCMaxAge},
		{"above the ceiling clamps down", 365 * 24 * time.Hour, MaxEPCMaxAge},
		{"in range is kept", 90 * time.Minute, 90 * time.Minute},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ClampEPCMaxAge(tc.in); got != tc.want {
				t.Errorf("ClampEPCMaxAge(%v) = %v, want %v", tc.in, got, tc.want)
			}
		})
	}
}
