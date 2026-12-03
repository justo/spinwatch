package capture

import (
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events"
)

func identifyAs(process string) func() events.Event {
	return func() events.Event { return events.Event{Process: process, PID: 7} }
}

func TestListingsEmitsTheFirstReadAtOnce(t *testing.T) {
	l := newListings(10 * time.Second)
	at := time.Unix(1000, 0)
	key := listingKey{pid: 7}

	first, ok := l.add(key, "/tank/a", at, identifyAs("find"))
	if !ok || first.Op != "list" || first.Path != "/tank/a" || first.Dirs != 1 || first.Process != "find" || !first.At.Equal(at) {
		t.Fatalf("first = %+v, %v; want an immediate list event for /tank/a", first, ok)
	}
	if !l.needsPath(key) {
		t.Error("the read after an emit starts a batch, so its path is needed")
	}
	if _, ok := l.add(key, "/tank/b", at.Add(time.Second), identifyAs("other")); ok {
		t.Error("a second read inside the window emitted at once")
	}
	if l.needsPath(key) {
		t.Error("a read mid-batch should not need its path resolved")
	}
}

// One read and a long scan must not look alike: the batch carries the count,
// the time of the last read and the identity of the first.
func TestListingsBatchesAScanPerWindow(t *testing.T) {
	l := newListings(10 * time.Second)
	start := time.Unix(1000, 0)
	key := listingKey{pid: 7}
	l.add(key, "/tank/a", start, identifyAs("find"))
	for i := 1; i <= 500; i++ {
		path := ""
		if l.needsPath(key) {
			path = "/tank/b"
		}
		l.add(key, path, start.Add(time.Duration(i)*10*time.Millisecond), identifyAs("exited"))
	}
	if got := l.due(start.Add(9 * time.Second)); len(got) != 0 {
		t.Fatalf("emitted before the window ran: %+v", got)
	}
	got := l.due(start.Add(10 * time.Second))
	if len(got) != 1 {
		t.Fatalf("due = %+v, want one batch", got)
	}
	batch := got[0]
	if batch.Dirs != 500 || batch.Path != "/tank/b" || batch.Process != "find" || !batch.At.Equal(start.Add(5*time.Second)) {
		t.Errorf("batch = %+v; want 500 dirs from /tank/b by find, at the last read", batch)
	}
}

func TestListingsForgetsAQuietProcess(t *testing.T) {
	l := newListings(10 * time.Second)
	start := time.Unix(1000, 0)
	key := listingKey{pid: 7}
	l.add(key, "/tank/a", start, identifyAs("ls"))

	if got := l.due(start.Add(10 * time.Second)); len(got) != 0 {
		t.Fatalf("a single read made a batch: %+v", got)
	}
	if len(l.open) != 0 {
		t.Fatalf("a process quiet for a window is still tracked: %v", l.open)
	}
	if _, ok := l.add(key, "/tank/a", start.Add(11*time.Second), identifyAs("ls")); !ok {
		t.Error("the next read after a quiet window did not emit at once")
	}
}

func TestListingsKeysByProcessAndMount(t *testing.T) {
	l := newListings(10 * time.Second)
	at := time.Unix(1000, 0)
	for _, key := range []listingKey{{pid: 7}, {pid: 8}, {pid: 7, mount: mountKey{id: 2}}} {
		if _, ok := l.add(key, "/tank/a", at, identifyAs("p")); !ok {
			t.Errorf("first read for %+v did not emit", key)
		}
	}
}
