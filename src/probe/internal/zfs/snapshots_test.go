package zfs

import (
	"slices"
	"strings"
	"testing"
	"time"
)

var snapT0 = time.Date(2026, 10, 22, 5, 0, 0, 0, time.UTC)

func TestSnapshotStore_CollapsesARunAndSplitsOnAGap(t *testing.T) {
	store := NewSnapshotStore(0)
	for i, ds := range []string{"tank/media", "tank/media/a", "tank/media/b"} {
		store.add("tank", SnapshotCreate, ds, "auto-1", snapT0.Add(time.Duration(i)*time.Millisecond))
	}
	store.add("tank", SnapshotDestroy, "tank/media", "auto-0", snapT0.Add(2*time.Second))
	store.add("tank", SnapshotCreate, "tank/media", "auto-2", snapT0.Add(time.Hour))

	got := store.Query("", snapT0.Add(-time.Minute), snapT0.Add(2*time.Hour))
	if len(got) != 3 {
		t.Fatalf("got %d batches, want 3: %+v", len(got), got)
	}
	run := got[2]
	if run.Op != SnapshotCreate || run.Count != 3 || run.Dataset != "tank/media" || !slices.Equal(run.Names, []string{"auto-1"}) {
		t.Errorf("recursive run = %+v", run)
	}
	if got[1].Op != SnapshotDestroy || got[0].Names[0] != "auto-2" {
		t.Errorf("order or ops wrong: %+v", got)
	}
}

func TestSnapshotStore_PoolsAndWindow(t *testing.T) {
	store := NewSnapshotStore(0)
	store.add("tank", SnapshotCreate, "tank", "a", snapT0)
	store.add("pool2", SnapshotCreate, "pool2/x", "a", snapT0)
	if got := store.Query("pool2", snapT0, snapT0); len(got) != 1 || got[0].Pool != "pool2" {
		t.Errorf("pool filter: %+v", got)
	}
	if got := store.Query("", snapT0.Add(time.Second), snapT0.Add(time.Minute)); len(got) != 0 {
		t.Errorf("window excludes both, got %+v", got)
	}
}

func TestSnapshotStore_NamesCappedAndCountKept(t *testing.T) {
	store := NewSnapshotStore(0)
	for i := range 50 {
		store.add("tank", SnapshotDestroy, "tank/ds", "auto-"+string(rune('a'+i%26))+string(rune('a'+i/26)), snapT0.Add(time.Duration(i)*100*time.Millisecond))
	}
	got := store.Query("", snapT0, snapT0.Add(time.Minute))
	if len(got) != 1 || got[0].Count != 50 || len(got[0].Names) != maxBatchNames {
		t.Fatalf("got %+v", got)
	}
}

func TestSnapshotStore_Capacity(t *testing.T) {
	store := NewSnapshotStore(2)
	for i := range 3 {
		store.add("tank", SnapshotCreate, "tank", "s", snapT0.Add(time.Duration(i)*time.Hour))
	}
	if got := store.Query("", snapT0.Add(-time.Hour), snapT0.Add(3*time.Hour)); len(got) != 2 || !got[1].Start.Equal(snapT0.Add(time.Hour)) {
		t.Errorf("oldest batch should be evicted: %+v", got)
	}
}

func TestCommonDataset(t *testing.T) {
	cases := [][3]string{
		{"tank/media", "tank/mediaarchive", "tank"},
		{"tank/a/b", "tank/a", "tank/a"},
		{"tank", "tank", "tank"},
	}
	for _, c := range cases {
		if got := commonDataset(c[0], c[1]); got != c[2] {
			t.Errorf("commonDataset(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
	}
}

func TestSnapshotEvent_IgnoresDatasetDestroyAndOtherHistory(t *testing.T) {
	cases := []Zevent{
		{Class: "sysevent.fs.zfs.history_event", HistoryName: "destroy", HistoryDS: "tank/gone"},
		{Class: "sysevent.fs.zfs.history_event", HistoryName: "create", HistoryDS: "tank/new"},
		{Class: "sysevent.fs.zfs.scrub_start", HistoryName: "snapshot", HistoryDS: "tank@x"},
	}
	for _, event := range cases {
		if _, _, _, ok := snapshotEvent(event); ok {
			t.Errorf("%+v read as a snapshot", event)
		}
	}
}

func recordCapture(t *testing.T, fixture string, pools ...string) []SnapshotBatch {
	t.Helper()
	sensor, _ := newTestZeventSensor(nil, pools...)
	store := NewSnapshotStore(0)
	sensor.SetSnapshots(store)
	text := readCapture(t, fixture)
	for range 2 { // the follower replays the whole ring on every restart
		parser := &zeventParser{emit: sensor.record}
		for _, line := range strings.Split(text, "\n") {
			parser.line(line)
		}
	}
	return store.Query("", time.Time{}, time.Now())
}

// 25.10.7 (zfs 2.3.9) and 27.0.0-RC.1 (zfs 2.4.4) post the same shape.
var snapshotReleases = []string{"", "-27"}

func TestSnapshotStore_CapturedManualAndMiddleware(t *testing.T) {
	for _, release := range snapshotReleases {
		got := recordCapture(t, "events-v-snapshot"+release+".txt", "pool1")
		if len(got) != 2 {
			t.Fatalf("%s: got %d batches, want one create and one destroy run: %+v", release, len(got), got)
		}
		for _, batch := range got {
			if batch.Pool != "pool1" || batch.Dataset != "pool1/sw338" || batch.Count != 7 ||
				!slices.Equal(batch.Names, []string{"manual1", "rec1", "mw1"}) {
				t.Errorf("%s: batch = %+v", release, batch)
			}
		}
		if got[0].Op != SnapshotDestroy || got[1].Op != SnapshotCreate {
			t.Errorf("%s: ops = %s, %s", release, got[0].Op, got[1].Op)
		}
	}
}

func TestSnapshotStore_CapturedScheduledTaskAndPrune(t *testing.T) {
	for _, release := range snapshotReleases {
		got := recordCapture(t, "events-v-snapshot-task"+release+".txt", "pool1")
		if len(got) != 2 {
			t.Fatalf("%s: got %+v", release, got)
		}
		create, prune := got[1], got[0]
		if create.Op != SnapshotCreate || create.Count != 3 || len(create.Names) != 1 {
			t.Errorf("%s: create = %+v", release, create)
		}
		if prune.Op != SnapshotDestroy || prune.Count != 6 || len(prune.Names) != 2 || prune.Dataset != "pool1/sw338" {
			t.Errorf("%s: prune = %+v", release, prune)
		}
	}
}

func TestSnapshotStore_UnwatchedPoolIgnored(t *testing.T) {
	if got := recordCapture(t, "events-v-snapshot.txt", "pool2"); len(got) != 0 {
		t.Errorf("pool1 snapshots recorded for a probe watching pool2: %+v", got)
	}
}
