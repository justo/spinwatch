package diskstats

import (
	"encoding/json"
	"io"
	"log/slog"
	"testing"
	"time"
)

// Real /proc/diskstats from TrueNAS 25.10 on kernel 6.12.99 — 20 fields, the
// flush-stats format. Device names are kernel names; nothing here identifies
// hardware. `sdd`/`sde` are a sleeping mirror, `sdc`/`sdf` an awake one.
const realDiskstats = `
 259       0 nvme0n1 212814 0 13627628 36667 2120530 0 53646538 941769 0 360612 1028599 0 0 0 0 78856 50162
 259       1 nvme0n1p1 402 0 47536 77 0 0 0 0 0 68 77 0 0 0 0 0 0
   8      48 sdd 22018736 1979 25218983832 185002478 732423 3470 22907360 1630837 0 78572860 187822775 0 0 0 0 28388 1189460
   8      32 sdc 8165970 3950 10156425608 136501286 1816971 82492 242534472 9135861 0 47480780 149623509 0 0 0 0 195138 3986362
   8      33 sdc1 8165752 3950 10156403512 136499462 1816971 82492 242534472 9135861 0 49973996 145635323 0 0 0 0 0 0
   8      64 sde 19718663 1786 25219063456 192337327 706435 3556 22907360 1722590 0 83160428 195349336 0 0 0 0 28388 1289418
   7       0 loop0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
 230       0 zd0 290 0 23296 76 0 0 0 0 0 76 76 0 0 0 0 0 0
`

func TestParsesRealTwentyFieldFormat(t *testing.T) {
	rows := parseDiskstats(realDiskstats)
	byDevice := map[string]Row{}
	for _, r := range rows {
		byDevice[r.Device] = r
	}

	sdd, ok := byDevice["sdd"]
	if !ok {
		t.Fatal("sdd missing")
	}
	if sdd.Major != 8 || sdd.Minor != 48 {
		t.Errorf("sdd major/minor = %d/%d, want 8/48", sdd.Major, sdd.Minor)
	}
	// The four counters that matter, read off the real line by offset.
	if sdd.ReadsCompleted != 22018736 {
		t.Errorf("reads completed = %d", sdd.ReadsCompleted)
	}
	if sdd.SectorsRead != 25218983832 {
		t.Errorf("sectors read = %d", sdd.SectorsRead)
	}
	if sdd.WritesCompleted != 732423 {
		t.Errorf("writes completed = %d", sdd.WritesCompleted)
	}
	if sdd.SectorsWritten != 22907360 {
		t.Errorf("sectors written = %d", sdd.SectorsWritten)
	}
	if sdd.IOTicks != 78572860 {
		t.Errorf("io ticks = %d", sdd.IOTicks)
	}
}

// Writes-completed sits two fields past sectors-read; a const block that let it
// default to the previous value would read the wrong column and still parse.
func TestWritesCompletedIsNotSectorsRead(t *testing.T) {
	rows := parseDiskstats("   8      32 sdc 100 0 200 0 300 0 400 0 0 500 0 0 0 0 0 0 0")
	if len(rows) != 1 {
		t.Fatalf("got %d rows", len(rows))
	}
	got := rows[0].Counters
	want := Counters{ReadsCompleted: 100, SectorsRead: 200, WritesCompleted: 300, SectorsWritten: 400, IOTicks: 500}
	if got != want {
		t.Errorf("counters = %+v, want %+v", got, want)
	}
}

func TestParsesShorterPreDiscardFormat(t *testing.T) {
	// 14 fields: the 4.18-and-earlier layout, which stops after io ticks.
	rows := parseDiskstats("   8       0 sda 1 2 3 4 5 6 7 8 0 9 10")
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	if rows[0].SectorsWritten != 7 || rows[0].IOTicks != 9 {
		t.Errorf("counters = %+v", rows[0].Counters)
	}
}

func TestSkipsShortAndGarbledLines(t *testing.T) {
	rows := parseDiskstats("   8       0 sda 1 2 3\nnot a stats line\n\n   x       y sdb 1 2 3 4 5 6 7 8 9 10 11")
	if len(rows) != 0 {
		t.Errorf("got %d rows, want 0: %+v", len(rows), rows)
	}
}

func TestDeltaMeasuresCompletedWork(t *testing.T) {
	before := Counters{ReadsCompleted: 10, SectorsRead: 100, WritesCompleted: 5, SectorsWritten: 50, IOTicks: 900}
	after := Counters{ReadsCompleted: 12, SectorsRead: 180, WritesCompleted: 5, SectorsWritten: 50, IOTicks: 940}

	d := diff(before, after)
	if d.Reset {
		t.Fatal("unexpected reset")
	}
	if d.ReadsCompleted != 2 || d.SectorsRead != 80 || d.WritesCompleted != 0 || d.IOTicks != 40 {
		t.Errorf("delta = %+v", d)
	}
	if !d.Any() {
		t.Error("reads moved, so Any() should hold")
	}
}

func TestIdenticalCountersReadAsNoIO(t *testing.T) {
	// The sleeping-drive case: sdd and sde were byte-identical across 300s.
	c := Counters{ReadsCompleted: 22018736, SectorsRead: 25218983832, WritesCompleted: 732423, IOTicks: 78572860}
	if d := diff(c, c); d.Any() {
		t.Errorf("frozen counters must not read as I/O: %+v", d)
	}
}

// A reboot resets counters to near zero. Subtracting would wrap into an
// enormous delta and report a sleeping drive as the busiest on the system.
func TestCounterGoingBackwardsIsAResetNotABurst(t *testing.T) {
	before := Counters{ReadsCompleted: 1_000_000, SectorsRead: 5_000_000}
	after := Counters{ReadsCompleted: 12, SectorsRead: 40}

	d := diff(before, after)
	if !d.Reset {
		t.Error("want Reset")
	}
	if d.Any() {
		t.Errorf("a reset must report no I/O, got %+v", d)
	}
}

func TestIOTicksAloneDoesNotClaimIO(t *testing.T) {
	before := Counters{IOTicks: 100}
	after := Counters{IOTicks: 140}
	if diff(before, after).Any() {
		t.Error("io ticks without completed reads or writes is not completed I/O")
	}
}

func TestStoreBracketsTheQueriedInterval(t *testing.T) {
	base := time.Unix(1_700_000_000, 0)
	store := NewStore(10)
	for i, reads := range []uint64{10, 10, 14, 20} {
		store.Add(Sample{
			Device:   "sdd",
			At:       base.Add(time.Duration(i) * 5 * time.Second),
			Counters: Counters{ReadsCompleted: reads},
		})
	}

	// A wake at +7s: bracket with the samples at +5s and +15s.
	got := store.Query(base.Add(6*time.Second), base.Add(20*time.Second))
	if len(got) != 1 {
		t.Fatalf("got %d windows", len(got))
	}
	if got[0].Delta.ReadsCompleted != 10 {
		t.Errorf("delta reads = %d, want 10 (14→20 measured from the 10 at +5s)", got[0].Delta.ReadsCompleted)
	}
	if !got[0].Spun() {
		t.Error("reads moved, so Spun() should hold")
	}
}

func TestStoreReportsNoSpinForASleepingDrive(t *testing.T) {
	base := time.Unix(1_700_000_000, 0)
	store := NewStore(10)
	frozen := Counters{ReadsCompleted: 22018736, SectorsWritten: 22907360}
	store.Add(Sample{Device: "sde", At: base, Counters: frozen})
	store.Add(Sample{Device: "sde", At: base.Add(300 * time.Second), Counters: frozen})

	got := store.Query(base, base.Add(300*time.Second))
	if len(got) != 1 {
		t.Fatalf("got %d windows", len(got))
	}
	if got[0].Spun() {
		t.Errorf("a frozen drive must not read as spun: %+v", got[0].Delta)
	}
}

func TestStoreSkipsDevicesWithoutABracketingPair(t *testing.T) {
	base := time.Unix(1_700_000_000, 0)
	store := NewStore(10)
	store.Add(Sample{Device: "sdd", At: base.Add(60 * time.Second)})

	// Interval entirely before the only sample: nothing brackets it.
	if got := store.Query(base, base.Add(30*time.Second)); len(got) != 0 {
		t.Errorf("got %d windows, want 0", len(got))
	}
}

// Capacity is per device so a busy disk cannot evict a quiet one's history and
// leave its wakes unanswerable.
func TestPerDeviceCapacity(t *testing.T) {
	base := time.Unix(1_700_000_000, 0)
	store := NewStore(2)
	for i := 0; i < 5; i++ {
		store.Add(Sample{Device: "sdc", At: base.Add(time.Duration(i) * time.Second)})
	}
	store.Add(Sample{Device: "sde", At: base, Counters: Counters{ReadsCompleted: 1}})
	store.Add(Sample{Device: "sde", At: base.Add(10 * time.Second), Counters: Counters{ReadsCompleted: 1}})

	latest := store.Latest()
	if len(latest) != 2 {
		t.Fatalf("want both devices, got %+v", latest)
	}
	if got := store.Query(base, base.Add(10*time.Second)); len(got) != 1 || got[0].Device != "sde" {
		t.Errorf("sde history should survive sdc's churn, got %+v", got)
	}
}

func TestSensorRecordsOnlyRequestedDevices(t *testing.T) {
	store := NewStore(10)
	s := &Sensor{
		store:     store,
		read:      func() (string, error) { return realDiskstats, nil },
		isWhole:   func(string) bool { return true },
		devicesFn: func() []string { return []string{"sdd", "sde"} },
		log:       discardLogger(),
	}
	s.sample()

	got := store.Latest()
	if len(got) != 2 {
		t.Fatalf("got %d devices, want 2: %+v", len(got), got)
	}
	if got[0].Device != "sdd" || got[1].Device != "sde" {
		t.Errorf("devices = %s, %s", got[0].Device, got[1].Device)
	}
}

// With no allowlist the whole-disk test is what keeps partitions, loop devices
// and zvols out — sdc1 and nvme0n1p1 are in the fixture for this reason.
func TestSensorFallsBackToWholeDisks(t *testing.T) {
	store := NewStore(10)
	whole := map[string]bool{"sdc": true, "sdd": true, "sde": true, "nvme0n1": true}
	s := &Sensor{
		store:     store,
		read:      func() (string, error) { return realDiskstats, nil },
		isWhole:   func(d string) bool { return whole[d] },
		devicesFn: func() []string { return nil },
		log:       discardLogger(),
	}
	s.sample()

	for _, sample := range store.Latest() {
		if !whole[sample.Device] {
			t.Errorf("recorded non-whole-disk %q", sample.Device)
		}
	}
	if len(store.Latest()) != 4 {
		t.Errorf("want 4 whole disks, got %d", len(store.Latest()))
	}
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// The wire shape is snake_case like every other probe type, and a Delta is one
// flat object — core decodes these, so the keys are a contract.
func TestJSONShape(t *testing.T) {
	w := Window{
		Device: "sdd",
		From:   time.Unix(1_700_000_000, 0).UTC(),
		To:     time.Unix(1_700_000_060, 0).UTC(),
		Delta:  Delta{Counters: Counters{ReadsCompleted: 2, SectorsRead: 80, IOTicks: 40}},
	}
	got, err := json.Marshal(w)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"device":"sdd","from":"2023-11-14T22:13:20Z","to":"2023-11-14T22:14:20Z",` +
		`"delta":{"reads_completed":2,"sectors_read":80,"writes_completed":0,` +
		`"sectors_written":0,"io_ticks":40,"reset":false}}`
	if string(got) != want {
		t.Errorf("\n got %s\nwant %s", got, want)
	}
}
