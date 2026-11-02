package drives

import (
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"
)

// newTestCache runs reads synchronously and on a clock the test owns, so the
// scheduling rules below are asserted rather than raced against.
func newTestCache(now *time.Time) *EPCCache {
	return NewEPCCache(EPCCacheConfig{
		Now:   func() time.Time { return *now },
		Spawn: func(f func()) { f() },
	})
}

func countingRead(calls *int, timers EPCTimers, err error) EPCTimersFn {
	return func(string) (EPCTimers, error) {
		*calls++
		return timers, err
	}
}

// awakeQuery is a 0xff poll of one drive with no standby timer known.
func awakeQuery() EPCQuery {
	return EPCQuery{Device: "/dev/sda", Serial: "SERIAL1", Awake: true, MaxAge: DefaultEPCMaxAge}
}

var errTransient = errors.New("openSeaChest_PowerControl timed out")

// The gate is the decode table's own flag, so the readings here come from it:
// IDLE_B and IDLE_C unload heads or slow the platters, and a read there lifts
// the drive out of the state being watched (#416).
func TestEPCCache_ReadsOnlyAt0xff(t *testing.T) {
	notAwake := map[string]PowerReading{
		"UNREADABLE": unreadable(errTransient),
	}
	for _, count := range []byte{0x80, 0x81, 0x82, 0x83, 0x00, 0x01, 0x40, 0x41, 0x7f} {
		mode := decodePowerMode(count)
		notAwake[mode.name] = PowerReading{State: mode.name, Awake: mode.awake}
	}
	for state, reading := range notAwake {
		t.Run(state, func(t *testing.T) {
			now := time.Now()
			c := newTestCache(&now)
			calls := 0
			q := awakeQuery()
			q.Awake = reading.Awake
			for range 3 {
				c.TimersFor(q, countingRead(&calls, EPCTimers{Supported: true}, nil))
				now = now.Add(MaxEPCMaxAge)
			}
			if calls != 0 {
				t.Errorf("openSeaChest ran %d times against a drive in %s", calls, state)
			}
		})
	}

	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	mode := decodePowerMode(0xff)
	q := awakeQuery()
	q.Awake = mode.awake
	read := countingRead(&calls, EPCTimers{Supported: true, StandbyZ: &EPCTimer{Enabled: true, Ms: 1800000}}, nil)
	if _, ok := c.TimersFor(q, read); ok {
		t.Error("the poll that schedules a read must not wait for it")
	}
	timers, ok := c.TimersFor(q, read)
	if !ok || timers.StandbyZ == nil || timers.StandbyZ.Ms != 1800000 {
		t.Errorf("timers = %+v ok=%v, want StandbyZ 1800000ms once read", timers, ok)
	}
	if calls != 1 {
		t.Errorf("expected exactly one read at 0xff, got %d", calls)
	}
}

// The read runs off the request path: GET /drives answers from cache on the
// tick that schedules it, and serves the value on a later one.
func TestEPCCache_ReadHappensInBackground(t *testing.T) {
	now := time.Now()
	release := make(chan struct{})
	done := make(chan struct{})
	c := NewEPCCache(EPCCacheConfig{
		Now: func() time.Time { return now },
		Spawn: func(f func()) {
			go func() {
				<-release
				f()
				close(done)
			}()
		},
	})
	read := func(string) (EPCTimers, error) { return EPCTimers{Supported: true}, nil }

	if _, ok := c.TimersFor(awakeQuery(), read); ok {
		t.Error("TimersFor must not block on the read it schedules")
	}
	close(release)
	<-done

	if _, ok := c.TimersFor(awakeQuery(), read); !ok {
		t.Error("expected the completed background read to be served")
	}
}

// One read in flight per drive, however many polls arrive meanwhile.
func TestEPCCache_OneReadInFlightPerDrive(t *testing.T) {
	now := time.Now()
	var pending []func()
	c := NewEPCCache(EPCCacheConfig{
		Now:   func() time.Time { return now },
		Spawn: func(f func()) { pending = append(pending, f) },
	})
	calls := 0
	read := countingRead(&calls, EPCTimers{Supported: true}, nil)

	for range 5 {
		c.TimersFor(awakeQuery(), read)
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

	c.TimersFor(awakeQuery(), read)
	c.TimersFor(awakeQuery(), read)
	renamed := EPCQuery{Device: "/dev/sdb", Serial: "SERIAL1", MaxAge: DefaultEPCMaxAge}
	if _, ok := c.TimersFor(renamed, read); !ok {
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
	read := func(string) (EPCTimers, error) {
		calls++
		return EPCTimers{Supported: true, StandbyZ: &EPCTimer{Enabled: true, Ms: int64(calls) * 1000}}, nil
	}

	c.TimersFor(awakeQuery(), read)
	now = now.Add(DefaultEPCMaxAge - time.Minute)
	if _, ok := c.TimersFor(awakeQuery(), read); !ok || calls != 1 {
		t.Errorf("a fresh reading must not be re-read: ok=%v calls=%d", ok, calls)
	}

	now = now.Add(2 * time.Minute)
	if _, ok := c.TimersFor(awakeQuery(), read); !ok {
		t.Fatal("the stale reading must still be served while its refresh runs")
	}
	if calls != 2 {
		t.Errorf("expected a refresh past the TTL, got %d calls", calls)
	}
	if timers, _ := c.TimersFor(awakeQuery(), read); timers.StandbyZ == nil || timers.StandbyZ.Ms != 2000 {
		t.Errorf("StandbyZ = %v, want the refreshed 2000", timers.StandbyZ)
	}
}

// A caller's short max age must not space two reads closer than the drive's
// standby timer allows, or a timer-resetting drive is held awake by refreshes.
func TestEPCCache_RefreshNeverSoonerThanTheReadGap(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	read := countingRead(&calls, EPCTimers{Supported: true}, nil)
	q := awakeQuery()
	q.Standby, q.MaxAge = 2*time.Hour, time.Hour

	c.TimersFor(q, read)
	now = now.Add(readGap(q.Standby) - time.Second)
	c.TimersFor(q, read)
	if calls != 1 {
		t.Fatalf("re-read %v after the last read, inside twice a %v standby timer", readGap(q.Standby)-time.Second, q.Standby)
	}
	now = now.Add(time.Second)
	c.TimersFor(q, read)
	if calls != 2 {
		t.Errorf("expected a refresh once the read gap passed, got %d calls", calls)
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
				c.TimersFor(awakeQuery(), read)
				now = now.Add(MaxEPCMaxAge)
			}
			if calls != 1 {
				t.Errorf("expected one attempt for a settled failure, got %d", calls)
			}
		})
	}
}

// A transient failure is retried no sooner than twice the drive's standby timer
// and never sooner than the floor; with no timer known, a full refresh interval.
func TestEPCCache_RetrySpacing(t *testing.T) {
	cases := []struct {
		name    string
		standby time.Duration
		maxAge  time.Duration
		want    time.Duration
	}{
		{"short timer takes the floor", 10 * time.Minute, DefaultEPCMaxAge, epcRetryFloor},
		{"30 min timer", 30 * time.Minute, DefaultEPCMaxAge, time.Hour},
		{"long timer", 2 * time.Hour, DefaultEPCMaxAge, 4 * time.Hour},
		{"timer beyond max age", 5 * time.Hour, DefaultEPCMaxAge, 10 * time.Hour},
		{"unknown takes the max age", 0, DefaultEPCMaxAge, DefaultEPCMaxAge},
		{"unknown never under the floor", 0, MinEPCMaxAge, epcRetryFloor},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Now()
			c := newTestCache(&now)
			calls := 0
			read := countingRead(&calls, EPCTimers{}, errTransient)
			q := awakeQuery()
			q.Standby, q.MaxAge = tc.standby, tc.maxAge

			c.TimersFor(q, read)
			start := now
			for now = start.Add(30 * time.Second); now.Before(start.Add(tc.want)); now = now.Add(30 * time.Second) {
				c.TimersFor(q, read)
			}
			now = start.Add(tc.want - time.Second)
			c.TimersFor(q, read)
			if calls != 1 {
				t.Fatalf("retried %d times within %v of a failure", calls-1, tc.want)
			}
			if tc.want < readGap(tc.standby) {
				t.Fatalf("case spaces retries %v, under the %v read gap", tc.want, readGap(tc.standby))
			}
			now = start.Add(tc.want)
			c.TimersFor(q, read)
			if calls != 2 {
				t.Errorf("expected a retry at %v, got %d calls", tc.want, calls)
			}
		})
	}
}

func TestEPCCache_RetryWaitsForAwake(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	read := countingRead(&calls, EPCTimers{}, errTransient)
	q := awakeQuery()

	c.TimersFor(q, read)
	now = now.Add(q.MaxAge)
	q.Awake = false
	c.TimersFor(q, read)
	if calls != 1 {
		t.Fatalf("retried a drive not at 0xff: %d calls", calls)
	}
	q.Awake = true
	c.TimersFor(q, read)
	if calls != 2 {
		t.Errorf("expected the retry on the next 0xff tick, got %d calls", calls)
	}
}

func TestEPCCache_GivesUpAfterConsecutiveFailures(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	read := countingRead(&calls, EPCTimers{}, errTransient)
	q := awakeQuery()

	for range epcMaxFailures + 5 {
		c.TimersFor(q, read)
		now = now.Add(MaxEPCMaxAge)
	}
	if calls != epcMaxFailures {
		t.Errorf("attempted %d reads, want %d and then none", calls, epcMaxFailures)
	}
}

// Only consecutive failures count, and a drive that has given up still serves
// the last reading it had.
func TestEPCCache_SuccessResetsTheFailureCount(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	var fail bool
	read := func(string) (EPCTimers, error) {
		calls++
		if fail {
			return EPCTimers{}, errTransient
		}
		return EPCTimers{Supported: true}, nil
	}
	q := awakeQuery()
	poll := func() {
		c.TimersFor(q, read)
		now = now.Add(MaxEPCMaxAge)
	}

	fail = true
	for range epcMaxFailures - 1 {
		poll()
	}
	fail = false
	poll()
	fail = true
	for range epcMaxFailures - 1 {
		poll()
	}
	if want := 2*epcMaxFailures - 1; calls != want {
		t.Fatalf("attempted %d reads, want %d: a success must reset the count", calls, want)
	}
	poll()
	poll()
	if want := 2 * epcMaxFailures; calls != want {
		t.Errorf("attempted %d reads, want %d: the run reaching %d must retire the drive", calls, want, epcMaxFailures)
	}
}

// Core has to tell a drive the cache gave up on from one never read, and judge
// how old a retired drive's last reading is, since nothing will refresh it.
func TestEPCCache_RetiredIsServedAsSuch(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	fail := false
	read := func(string) (EPCTimers, error) {
		if fail {
			return EPCTimers{}, errTransient
		}
		return EPCTimers{Supported: true}, nil
	}
	q := awakeQuery()
	readAt := now

	c.TimersFor(q, read)
	fail = true
	for range epcMaxFailures {
		now = now.Add(q.MaxAge)
		c.TimersFor(q, read)
	}

	long := q
	long.MaxAge = MaxEPCMaxAge
	got, ok := c.TimersFor(long, read)
	if !ok || got.Status != EPCStatusRetired || got.EPCTimers == nil || got.ReadAt != readAt.Unix() {
		t.Errorf("got %+v ok=%v, want the last reading, retired, with its read_at", got, ok)
	}
	got, ok = c.TimersFor(q, read)
	if !ok || got.Status != EPCStatusRetired || got.EPCTimers != nil || got.ReadAt != 0 {
		t.Errorf("got %+v ok=%v, want retired with the reading dropped once older than max age", got, ok)
	}
}

func TestEPCCache_RetiredWithNoReadingIsStillServed(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	read := countingRead(new(int), EPCTimers{}, errTransient)
	for range epcMaxFailures {
		c.TimersFor(awakeQuery(), read)
		now = now.Add(DefaultEPCMaxAge)
	}
	got, ok := c.TimersFor(awakeQuery(), read)
	if !ok || got.Status != EPCStatusRetired || got.EPCTimers != nil {
		t.Errorf("got %+v ok=%v, want status retired and no timers", got, ok)
	}
}

func TestEPCReading_JSON(t *testing.T) {
	for _, tc := range []struct {
		reading EPCReading
		want    string
	}{
		{EPCReading{Status: EPCStatusRetired}, `{"status":"retired"}`},
		{EPCReading{Status: EPCStatusOK, ReadAt: 1700000000, EPCTimers: &EPCTimers{Supported: false}},
			`{"status":"ok","read_at":1700000000,"supported":false}`},
	} {
		got, err := json.Marshal(tc.reading)
		if err != nil || string(got) != tc.want {
			t.Errorf("json = %s (%v), want %s", got, err, tc.want)
		}
	}
}

// openSeaChest's "not supported" is the drive's answer, and a drive does not
// grow EPC, so it is served and never asked again.
func TestEPCCache_UnsupportedIsSettled(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	read := countingRead(&calls, EPCTimers{Supported: false}, nil)
	for range 3 {
		c.TimersFor(awakeQuery(), read)
		now = now.Add(MaxEPCMaxAge)
	}
	got, ok := c.TimersFor(awakeQuery(), read)
	if !ok || got.Status != EPCStatusOK || got.EPCTimers == nil || got.Supported {
		t.Errorf("got %+v ok=%v, want supported=false served", got, ok)
	}
	if calls != 1 {
		t.Errorf("asked an EPC-less drive %d times, want once", calls)
	}
}

// TrueNAS does not mirror every drive's own timer, so with HDD Standby ALWAYS ON
// the drive's enabled Standby Z still spaces the reads.
func TestEPCCache_DriveStandbyZSpacesReads(t *testing.T) {
	for _, tc := range []struct {
		name    string
		z       EPCTimer
		wantGap time.Duration
	}{
		{"enabled Standby Z", EPCTimer{Enabled: true, Ms: (2 * time.Hour).Milliseconds()}, 4 * time.Hour},
		{"disabled Standby Z is no timer", EPCTimer{Enabled: false, Ms: (2 * time.Hour).Milliseconds()}, time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			now := time.Now()
			c := newTestCache(&now)
			calls := 0
			read := countingRead(&calls, EPCTimers{Supported: true, StandbyZ: &tc.z}, nil)
			q := awakeQuery()
			q.Standby, q.MaxAge = 0, time.Hour

			c.TimersFor(q, read)
			start := now
			now = start.Add(tc.wantGap - time.Second)
			c.TimersFor(q, read)
			if calls != 1 {
				t.Fatalf("re-read %v after the last read, want none before %v", tc.wantGap-time.Second, tc.wantGap)
			}
			now = start.Add(tc.wantGap)
			c.TimersFor(q, read)
			if calls != 2 {
				t.Errorf("expected a refresh at %v, got %d calls", tc.wantGap, calls)
			}
		})
	}
}

func TestEPCCache_NoSerialNeverReads(t *testing.T) {
	now := time.Now()
	c := newTestCache(&now)
	calls := 0
	q := awakeQuery()
	q.Serial = ""

	if _, ok := c.TimersFor(q, countingRead(&calls, EPCTimers{}, nil)); ok {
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
	read := countingRead(&calls, EPCTimers{Supported: true}, nil)
	q := awakeQuery()

	q.MaxAge = 6 * time.Hour
	c.TimersFor(q, read)
	now = now.Add(time.Hour)
	if _, ok := c.TimersFor(q, read); !ok || calls != 1 {
		t.Fatalf("still fresh under the old window: ok=%v calls=%d", ok, calls)
	}

	q.MaxAge = 30 * time.Minute
	if _, ok := c.TimersFor(q, read); !ok {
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
