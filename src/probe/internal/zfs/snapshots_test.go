package zfs

import (
	"slices"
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
