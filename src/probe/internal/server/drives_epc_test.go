package server

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/drives"
)

// pollDrives re-requests until want is satisfied. GET /drives never waits for
// an EPC read, so the value arrives on a later request than the one that
// triggered it — the wait here is the point, not a workaround.
func pollDrives(t *testing.T, h http.Handler, want func(Drive) bool) Drive {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	var last Drive
	for time.Now().Before(deadline) {
		var list []Drive
		mustDecodeJSON(t, doGet(t, h, "/drives"), &list)
		if len(list) != 1 {
			t.Fatalf("expected 1 drive, got %d", len(list))
		}
		last = list[0]
		if want(last) {
			return last
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("condition never held; last drive = %+v", last)
	return last
}

func epcOpts(t *testing.T, count byte, read drives.EPCTimersFn) Config {
	t.Helper()
	opts := defaultOpts()
	opts.Pools = func() map[string]string { return map[string]string{"/dev/sda": "mypool"} }
	opts.ATA = testATA(reply(count), sn001)
	opts.EPCTimers = read
	return opts
}

func TestHandleDrives_EPCServedOnceRead(t *testing.T) {
	ms := int64(1800000)
	h := buildServer(epcOpts(t, 0xff, func(string) (drives.EPCTimers, error) {
		return drives.EPCTimers{Supported: true, StandbyZ: &drives.EPCTimer{Enabled: true, Ms: ms}}, nil
	})).Handler()

	d := pollDrives(t, h, func(d Drive) bool { return d.EPC != nil })
	if d.EPC.StandbyZ == nil || d.EPC.StandbyZ.Ms != 1800000 {
		t.Errorf("standby_z = %+v, want 1800000ms", d.EPC.StandbyZ)
	}
	if !d.EPC.Supported {
		t.Error("supported = false, want true")
	}
}

// The first response cannot carry timers: waiting for openSeaChest would put a
// 20s host command inside the web service's 5s poll budget.
func TestHandleDrives_EPCNeverBlocksTheResponse(t *testing.T) {
	blocked := make(chan struct{})
	t.Cleanup(func() { close(blocked) })
	h := buildServer(epcOpts(t, 0xff, func(string) (drives.EPCTimers, error) {
		<-blocked
		return drives.EPCTimers{}, nil
	})).Handler()

	done := make(chan Drive, 1)
	go func() {
		var list []Drive
		mustDecodeJSON(t, doGet(t, h, "/drives"), &list)
		done <- list[0]
	}()

	select {
	case d := <-done:
		if d.EPC != nil {
			t.Error("epc must be absent while its read is still running")
		}
		if d.State != drives.ActiveOrIdle {
			t.Errorf("state = %q, want ACTIVE or IDLE", d.State)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("GET /drives blocked on the EPC read")
	}
}

func TestHandleDrives_EPCOmittedForSleepingDrive(t *testing.T) {
	reads := make(chan string, 1)
	h := buildServer(epcOpts(t, 0x00, func(device string) (drives.EPCTimers, error) {
		reads <- device
		return drives.EPCTimers{}, nil
	})).Handler()

	for range 3 {
		var list []Drive
		mustDecodeJSON(t, doGet(t, h, "/drives"), &list)
		if list[0].EPC != nil {
			t.Fatal("epc must be absent for a drive that has never read 0xff")
		}
	}
	select {
	case device := <-reads:
		t.Errorf("openSeaChest must never be run against sleeping %s", device)
	case <-time.After(100 * time.Millisecond):
	}
}

// The freshness bound rides on the request (#238), so the web service can carry
// the user's setting without the probe holding a copy or being restarted.
func TestHandleDrives_EPCMaxAgeComesFromTheQuery(t *testing.T) {
	reads := make(chan struct{}, 8)
	h := buildServer(epcOpts(t, 0xff, func(string) (drives.EPCTimers, error) {
		reads <- struct{}{}
		return drives.EPCTimers{Supported: true}, nil
	})).Handler()

	pollDrives(t, h, func(d Drive) bool { return d.EPC != nil })
	<-reads

	// Still inside any supported window: no second read.
	for range 3 {
		var list []Drive
		mustDecodeJSON(t, doGet(t, h, "/drives?epc_max_age=21600"), &list)
	}
	select {
	case <-reads:
		t.Error("a reading younger than the requested max age must not be re-read")
	case <-time.After(100 * time.Millisecond):
	}

	// A zero-age request clamps to the floor rather than re-reading every tick.
	var list []Drive
	mustDecodeJSON(t, doGet(t, h, "/drives?epc_max_age=0"), &list)
	select {
	case <-reads:
		t.Error("epc_max_age=0 must take the default, not force a re-read")
	case <-time.After(100 * time.Millisecond):
	}
}

// disk.query's hddstandby reaches the cache: a 30 min timer holds re-reads off for
// 2 × 30 min even when the caller asks for 5 (#416). ALWAYS ON is the control.
func TestHandleDrives_EPCReadsSpacedByHDDStandby(t *testing.T) {
	for _, tc := range []struct {
		standby string
		gap     time.Duration
	}{
		{"30", time.Hour},
		{"ALWAYS ON", 5 * time.Minute},
	} {
		t.Run(tc.standby, func(t *testing.T) {
			var clock atomic.Int64
			start := time.Now()
			clock.Store(start.UnixNano())
			var reads atomic.Int32
			opts := epcOpts(t, 0xff, func(string) (drives.EPCTimers, error) {
				reads.Add(1)
				return drives.EPCTimers{Supported: true}, nil
			})
			opts.HDDStandby = func() map[string]string { return map[string]string{"/dev/sda": tc.standby} }
			opts.EPCCache = drives.NewEPCCache(drives.EPCCacheConfig{
				Now:   func() time.Time { return time.Unix(0, clock.Load()) },
				Spawn: func(f func()) { f() },
			})
			h := buildServer(opts).Handler()
			poll := func(at time.Duration) int32 {
				clock.Store(start.Add(at).UnixNano())
				var list []Drive
				mustDecodeJSON(t, doGet(t, h, "/drives?epc_max_age=300"), &list)
				return reads.Load()
			}

			poll(0)
			for _, at := range []time.Duration{tc.gap / 2, tc.gap - time.Second} {
				if got := poll(at); got != 1 {
					t.Fatalf("re-read %v after the first read with hdd_standby %q, want none before %v", at, tc.standby, tc.gap)
				}
			}
			if got := poll(tc.gap); got != 2 {
				t.Errorf("reads = %d at %v, want the re-read due then", got, tc.gap)
			}
		})
	}
}

func TestEPCMaxAgeParsing(t *testing.T) {
	cases := map[string]time.Duration{
		"/drives":                       drives.DefaultEPCMaxAge,
		"/drives?epc_max_age=":          drives.DefaultEPCMaxAge,
		"/drives?epc_max_age=nonsense":  drives.DefaultEPCMaxAge,
		"/drives?epc_max_age=5400":      90 * time.Minute,
		"/drives?epc_max_age=1":         drives.MinEPCMaxAge,
		"/drives?epc_max_age=999999999": drives.MaxEPCMaxAge,
	}
	for rawURL, want := range cases {
		if got := epcMaxAge(httptest.NewRequest(http.MethodGet, rawURL, nil)); got != want {
			t.Errorf("%s → %v, want %v", rawURL, got, want)
		}
	}
}
