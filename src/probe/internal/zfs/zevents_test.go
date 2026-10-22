package zfs

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

func parseZevents(t *testing.T, text string) (events []Zevent, dropped []int) {
	t.Helper()
	parser := &zeventParser{
		emit:    func(e Zevent) { events = append(events, e) },
		dropped: func(n int) { dropped = append(dropped, n) },
	}
	for _, line := range strings.Split(text, "\n") {
		parser.line(line)
	}
	return events, dropped
}

func TestZeventParser_CapturedLog(t *testing.T) {
	events, _ := parseZevents(t, readCapture(t, "events-v.txt"))
	if len(events) != 5 {
		t.Fatalf("got %d events, want 5", len(events))
	}
	for i, event := range events {
		if event.EID != uint64(i+1) || event.Pool != "boot-pool" {
			t.Errorf("event %d = %+v", i, event)
		}
	}
	first := events[0]
	if first.Class != "sysevent.fs.zfs.history_event" {
		t.Errorf("class = %q", first.Class)
	}
	// The header prints Sep 19 21:41:54 in the host's zone; the epoch is 04:41 UTC
	// the next day, which is why the header's timestamp is never used.
	if want := time.Date(2026, 9, 20, 4, 41, 54, 476000000, time.UTC); !first.At.Equal(want) {
		t.Errorf("at = %v, want %v", first.At.UTC(), want)
	}
}

const scanZevents = `TIME                           CLASS
Oct 01 2026 10:00:00.000000000 sysevent.fs.zfs.scrub_start
        class = "sysevent.fs.zfs.scrub_start"
        pool = "tank"
        time = 0x6a000000 0x0
        eid = 0x10

Oct 01 2026 10:00:05.000000000 sysevent.fs.zfs.resilver_start
        class = "sysevent.fs.zfs.resilver_start"
        pool = "tank"
        resilver_type = "sequential"
        time = 0x6a000005 0x0
        eid = 0x11

Oct 01 2026 10:00:09.000000000 sysevent.fs.zfs.trim_finish
        class = "sysevent.fs.zfs.trim_finish"
        pool = "pool2"
        time = 0x6a000009 0x0
        eid = 0x19

`

func TestZeventParser_CapturedScrubAndTrim(t *testing.T) {
	events, _ := parseZevents(t, readCapture(t, "events-v-scrub-trim.txt"))
	counts := map[Kind]int{}
	for _, event := range events {
		if event.Pool != "pool1" || event.At.IsZero() {
			t.Errorf("event %d = %+v", event.EID, event)
		}
		if kind, ok := zeventKind(event); ok {
			counts[kind]++
		}
	}
	if len(events) != 28 || counts[Scrub] != 2 || counts[Trim] != 12 {
		t.Fatalf("%d events, kinds %v; want 28 events, 2 scrub and 12 trim (a pair per leaf)", len(events), counts)
	}
}

func TestZeventParser_CapturedScrubAndTrimOnZFS24(t *testing.T) {
	events, _ := parseZevents(t, readCapture(t, "events-v-scrub-trim-zfs-2.4.txt"))
	var kinds []Kind
	for _, event := range events {
		if kind, ok := zeventKind(event); ok && event.Pool == "pool2" {
			kinds = append(kinds, kind)
		}
	}
	if want := []Kind{Scrub, Scrub, Trim, Trim, Trim, Trim}; !slices.Equal(kinds, want) {
		t.Fatalf("kinds = %v, want %v (a start/finish pair per leaf of the mirror)", kinds, want)
	}
}

func TestZeventParser_CapturedRebuildThenResilver(t *testing.T) {
	events, _ := parseZevents(t, readCapture(t, "events-v-rebuild-resilver.txt"))
	var kinds []Kind
	for _, event := range events {
		if kind, ok := zeventKind(event); ok {
			kinds = append(kinds, kind)
		}
	}
	// A sequential rebuild is followed by the scrub ZFS starts on its own.
	want := []Kind{Rebuild, Rebuild, Scrub, Scrub, Resilver, Resilver}
	if !slices.Equal(kinds, want) {
		t.Fatalf("kinds = %v, want %v", kinds, want)
	}
}

func TestZeventParser_CapturedHistoryOnlyKinds(t *testing.T) {
	cases := []struct {
		fixture string
		want    []Kind
	}{
		// One activated + one complete per leaf of the two-way mirror.
		{"events-v-initialize.txt", []Kind{Initialize, Initialize, Initialize, Initialize}},
		// zfs_scrub_after_expand scrubs once the reflow completes.
		{"events-v-raidz-expand.txt", []Kind{Expand, Expand, Scrub, Scrub}},
	}
	for _, tc := range cases {
		events, _ := parseZevents(t, readCapture(t, tc.fixture))
		var kinds []Kind
		for _, event := range events {
			if kind, ok := zeventKind(event); ok {
				kinds = append(kinds, kind)
			}
		}
		if !slices.Equal(kinds, tc.want) {
			t.Errorf("%s: kinds = %v, want %v", tc.fixture, kinds, tc.want)
		}
	}
}

func TestZeventParser_CapturedInterruptions(t *testing.T) {
	// Scrub start/pause/resume/cancel, trim start/suspend/resume/cancel per leaf, a
	// healing resilver whose new leaf was detached, and a cancelled rebuild.
	want := []Kind{
		Scrub, Scrub, Scrub, Scrub,
		Trim, Trim, Trim, Trim, Trim, Trim, Trim, Trim,
		Resilver, Resilver,
		Rebuild, Rebuild,
	}
	for _, fixture := range []string{"events-v-scan-interruptions.txt", "events-v-scan-interruptions-zfs-2.4.txt"} {
		events, _ := parseZevents(t, readCapture(t, fixture))
		var kinds []Kind
		for _, event := range events {
			if event.Pool != "pool2" || event.At.IsZero() {
				t.Errorf("%s: event %d = %+v", fixture, event.EID, event)
			}
			if kind, ok := zeventKind(event); ok {
				kinds = append(kinds, kind)
			}
		}
		if !slices.Equal(kinds, want) {
			t.Errorf("%s: kinds = %v, want %v", fixture, kinds, want)
		}
	}
}

func TestZeventKinds_EveryMappedClassIsCaptured(t *testing.T) {
	fixtures, err := filepath.Glob(filepath.Join("..", "..", "test", "hostsim", "testdata", "zpool", "events-v*.txt"))
	if err != nil || len(fixtures) == 0 {
		t.Fatalf("no zpool events fixtures: %v", err)
	}
	seen := map[string]bool{}
	for _, fixture := range fixtures {
		events, _ := parseZevents(t, readCapture(t, filepath.Base(fixture)))
		for _, event := range events {
			seen[event.Class] = true
		}
	}
	for class := range zeventKinds {
		if !seen[class] {
			t.Errorf("%s is mapped but no capture contains it", class)
		}
	}
}

func TestZeventParser_CapturedDroppedCountsTheEidGap(t *testing.T) {
	cases := []struct {
		fixture string
		lost    int
	}{
		{"events-v-dropped.txt", 0x37b - 0x74 - 1},
		{"events-v-dropped-zfs-2.4.txt", 0x2c2 - 0x75 - 1},
	}
	for _, tc := range cases {
		events, lost := parseZevents(t, readCapture(t, tc.fixture))
		if len(events) != 2 || !slices.Equal(lost, []int{tc.lost}) {
			t.Errorf("%s: %d events, lost %v; want 2 events and [%d] — zpool printed \"dropped 1 events\"",
				tc.fixture, len(events), lost, tc.lost)
		}
	}
}

func TestZeventParser_DroppedBeforeAnyEventIsRateLimitingNotLoss(t *testing.T) {
	// A restarted follower's first read carries any ereports rate-limited since
	// the last read, and has no cursor that could have fallen off the ring.
	_, lost := parseZevents(t, "dropped 3 events\n"+strings.SplitAfter(scanZevents, "TIME                           CLASS\n")[1])
	if !slices.Equal(lost, []int{0}) {
		t.Fatalf("lost = %v, want [0]", lost)
	}
}

func TestZeventParser_DroppedBeforeAnUnreadableEidIsUnknown(t *testing.T) {
	text := "Oct 01 2026 10:00:00.000000000 sysevent.fs.zfs.scrub_start\n        eid = 0x10\n\n" +
		"dropped 1 events\nOct 01 2026 10:00:09.000000000 sysevent.fs.zfs.scrub_finish\n        eid = garbage\n\n"
	if _, lost := parseZevents(t, text); !slices.Equal(lost, []int{-1}) {
		t.Fatalf("lost = %v, want [-1]", lost)
	}
}

func TestZeventParser_EmbeddedNvlistKeysDoNotOverwriteTheEvents(t *testing.T) {
	// The nested layout is a guess — no capture holds one — but any deeper
	// indent is enough to tell the event's own keys from an embedded list's.
	nested := strings.Join([]string{
		"Oct 01 2026 10:00:00.000000000 sysevent.fs.zfs.scrub_start",
		`        pool = "tank"`,
		"        nested = (embedded nvlist)",
		`                pool = "other"`,
		"                time = 0x1 0x0",
		"                eid = 0x99",
		"        (end nested)",
		"        time = 0x6a000000 0x0",
		"        eid = 0x10",
		"",
	}, "\n")
	events, _ := parseZevents(t, nested)
	if len(events) != 1 {
		t.Fatalf("got %d events", len(events))
	}
	if got := events[0]; got.Pool != "tank" || got.EID != 0x10 || !got.At.Equal(time.Unix(0x6a000000, 0)) {
		t.Fatalf("event = %+v, want tank / eid 0x10 / its own time", got)
	}
}

func TestZeventParser_ScanClasses(t *testing.T) {
	events, _ := parseZevents(t, scanZevents)
	want := []Kind{Scrub, Rebuild, Trim}
	if len(events) != len(want) {
		t.Fatalf("got %d events, want %d", len(events), len(want))
	}
	for i, event := range events {
		if kind, ok := zeventKind(event); !ok || kind != want[i] {
			t.Errorf("event %d (%s) kind = %q, want %q", i, event.Class, kind, want[i])
		}
	}
	if _, ok := zeventKind(Zevent{Class: "sysevent.fs.zfs.config_sync"}); ok {
		t.Error("config_sync must not count as maintenance")
	}
}

func TestZeventParser_EmitsOnBlankLineWithoutWaitingForTheNextEvent(t *testing.T) {
	var events []Zevent
	parser := &zeventParser{emit: func(e Zevent) { events = append(events, e) }}
	for _, line := range strings.Split(strings.SplitAfter(scanZevents, "eid = 0x10\n")[0], "\n") {
		parser.line(line)
	}
	if len(events) != 1 {
		t.Fatalf("a blocked follower must still emit its newest event; got %d", len(events))
	}
}

func newTestZeventSensor(follow followFn, pools ...string) (*ZeventSensor, *ActivityStore) {
	store := NewActivityStore(16)
	sensor := NewZeventSensor(store, func() []string { return pools }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	sensor.followFn = follow
	return sensor, store
}

func replay(text string) followFn {
	return func(ctx context.Context, onLine func(string)) error {
		for _, line := range strings.Split(text, "\n") {
			onLine(line)
		}
		<-ctx.Done()
		return ctx.Err()
	}
}

func TestZeventSensor_RecordsWatchedPoolsAtEventTime(t *testing.T) {
	sensor, store := newTestZeventSensor(replay(scanZevents), "tank")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- sensor.Run(ctx) }()
	deadline := time.Now().Add(5 * time.Second)
	for len(store.Query("", time.Time{}, time.Now())) < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done

	got := store.Query("", time.Time{}, time.Now())
	if len(got) != 2 {
		t.Fatalf("got %+v, want tank's scrub and rebuild only", got)
	}
	if got[1].Kind != Scrub || !got[1].At.Equal(time.Unix(0x6a000000, 0)) {
		t.Errorf("oldest = %+v, want the scrub at its event time", got[1])
	}
	if got[0].Kind != Rebuild {
		t.Errorf("newest = %+v, want rebuild", got[0])
	}
}

func TestZeventSensor_RestartSkipsTheReplayedRing(t *testing.T) {
	defer func(saved time.Duration) { followBackoffMin = saved }(followBackoffMin)
	followBackoffMin = time.Millisecond

	runs := make(chan int, 4)
	count := 0
	follow := func(ctx context.Context, onLine func(string)) error {
		count++
		for _, line := range strings.Split(scanZevents, "\n") {
			onLine(line)
		}
		runs <- count
		if count == 1 {
			return errors.New("zpool exited")
		}
		<-ctx.Done()
		return ctx.Err()
	}
	sensor, store := newTestZeventSensor(follow, "tank")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- sensor.Run(ctx) }()
	for range 2 {
		select {
		case <-runs:
		case <-time.After(5 * time.Second):
			t.Fatal("follower was not restarted")
		}
	}
	cancel()
	<-done

	if got := store.Query("", time.Time{}, time.Now()); len(got) != 2 {
		t.Fatalf("a replayed ring must not double-record; got %d samples", len(got))
	}
}

func TestZeventSensor_WaitsForDiscoveryBeforeReplaying(t *testing.T) {
	defer func(saved time.Duration) { poolsWaitPoll = saved }(poolsWaitPoll)
	poolsWaitPoll = time.Millisecond

	var mu sync.Mutex
	var pools []string
	sensor, store := newTestZeventSensor(replay(scanZevents))
	sensor.poolsFn = func() []string { mu.Lock(); defer mu.Unlock(); return pools }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error)
	go func() { done <- sensor.Run(ctx) }()
	time.Sleep(20 * time.Millisecond)
	mu.Lock()
	pools = []string{"tank"}
	mu.Unlock()
	deadline := time.Now().Add(5 * time.Second)
	for len(store.Query("", time.Time{}, time.Now())) < 2 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done

	if got := store.Query("", time.Time{}, time.Now()); len(got) != 2 {
		t.Fatalf("a ring replayed before discovery named a pool was lost; got %+v", got)
	}
}
