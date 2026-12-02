package events_test

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events"
)

func makeEvent(path string, at time.Time) events.Event {
	return events.Event{Process: "testproc", PID: 1, Path: path, At: at}
}

// --- Construction ---

func TestNewBuffer_InitialState(t *testing.T) {
	b := events.NewBuffer(10)
	if b.Count() != 0 {
		t.Errorf("Count() = %d, want 0", b.Count())
	}
	if b.Capacity() != 10 {
		t.Errorf("Capacity() = %d, want 10", b.Capacity())
	}
}

func TestNewBuffer_CapacityMatchesInput(t *testing.T) {
	for _, cap := range []int{1, 50, 10000} {
		b := events.NewBuffer(cap)
		if b.Capacity() != cap {
			t.Errorf("cap=%d: Capacity() = %d, want %d", cap, b.Capacity(), cap)
		}
	}
}

// --- Add / Count ---

func TestBuffer_AddIncreasesCount(t *testing.T) {
	b := events.NewBuffer(5)
	now := time.Now()
	for i := 1; i <= 5; i++ {
		b.Add(makeEvent("/data/file", now))
		if b.Count() != i {
			t.Errorf("after %d adds: Count() = %d, want %d", i, b.Count(), i)
		}
	}
}

func TestBuffer_CountCappedAtCapacity(t *testing.T) {
	b := events.NewBuffer(3)
	now := time.Now()
	for range 10 {
		b.Add(makeEvent("/data/file", now))
	}
	if b.Count() != 3 {
		t.Errorf("Count() = %d, want 3 (capacity)", b.Count())
	}
}

func TestBuffer_SingleCapacity_AlwaysHoldsLatest(t *testing.T) {
	b := events.NewBuffer(1)
	base := time.Unix(1000, 0)
	b.Add(makeEvent("/data/first", base))
	b.Add(makeEvent("/data/second", base.Add(time.Second)))

	if b.Count() != 1 {
		t.Errorf("Count() = %d, want 1", b.Count())
	}
	evts := b.Query(base.Add(time.Second), time.Minute, []string{"/data/"})
	if len(evts) != 1 || evts[0].Path != "/data/second" {
		t.Errorf("expected only /data/second, got %v", evts)
	}
}

// --- Query: empty buffer ---

func TestBuffer_QueryEmptyBuffer(t *testing.T) {
	b := events.NewBuffer(10)
	evts := b.Query(time.Now(), time.Minute, []string{"/"})
	if len(evts) != 0 {
		t.Errorf("empty buffer: expected no results, got %v", evts)
	}
}

func TestBuffer_QueryReturnsNonNilSlice(t *testing.T) {
	// Query must return a non-nil slice so callers can safely json.Marshal it
	// as [] rather than null.
	b := events.NewBuffer(10)
	evts := b.Query(time.Now(), time.Minute, []string{"/data/"})
	if evts == nil {
		t.Error("Query returned nil; callers get JSON null instead of []")
	}
}

// --- Query: time window ---

func TestBuffer_QueryWindowFiltering(t *testing.T) {
	b := events.NewBuffer(100)
	at := time.Unix(1000, 0)
	window := 30 * time.Second

	b.Add(makeEvent("/data/before", at.Add(-window-time.Second))) // strictly before lo
	b.Add(makeEvent("/data/at-lo", at.Add(-window)))              // exactly at lo (inclusive)
	b.Add(makeEvent("/data/inside", at))                          // inside window
	b.Add(makeEvent("/data/at-hi", at.Add(window)))               // exactly at hi (inclusive)
	b.Add(makeEvent("/data/after", at.Add(window+time.Second)))   // strictly after hi

	evts := b.Query(at, window, []string{"/data/"})
	if len(evts) != 3 {
		t.Errorf("expected 3 (at-lo, inside, at-hi), got %d: %v", len(evts), evts)
	}
	for _, e := range evts {
		if e.Path == "/data/before" || e.Path == "/data/after" {
			t.Errorf("out-of-window event %q returned", e.Path)
		}
	}
}

func TestBuffer_QueryBoundaryInclusion(t *testing.T) {
	b := events.NewBuffer(10)
	at := time.Unix(1000, 0)
	window := time.Minute

	b.Add(makeEvent("/data/lo", at.Add(-window)))
	b.Add(makeEvent("/data/hi", at.Add(window)))

	evts := b.Query(at, window, []string{"/data/"})
	if len(evts) != 2 {
		t.Errorf("lo and hi should be inclusive, got %d: %v", len(evts), evts)
	}
}

func TestBuffer_QueryZeroWindowIsPointQuery(t *testing.T) {
	b := events.NewBuffer(10)
	at := time.Unix(1000, 0)

	b.Add(makeEvent("/data/exact", at))
	b.Add(makeEvent("/data/before", at.Add(-time.Nanosecond)))
	b.Add(makeEvent("/data/after", at.Add(time.Nanosecond)))

	evts := b.Query(at, 0, []string{"/data/"})
	if len(evts) != 1 {
		t.Errorf("zero window: expected 1 event, got %d: %v", len(evts), evts)
	}
	if len(evts) > 0 && evts[0].Path != "/data/exact" {
		t.Errorf("zero window: got %q, want /data/exact", evts[0].Path)
	}
}

// --- Query: path prefix filtering ---

func TestBuffer_QueryPathPrefixFiltering(t *testing.T) {
	b := events.NewBuffer(100)
	now := time.Now()
	b.Add(makeEvent("/pool/data/file.txt", now))
	b.Add(makeEvent("/other/path/file.txt", now))
	b.Add(makeEvent("/pool/backup/file.txt", now))

	evts := b.Query(now, time.Minute, []string{"/pool/data"})
	if len(evts) != 1 {
		t.Errorf("prefix /pool/data: expected 1 match, got %d", len(evts))
	}
	if len(evts) > 0 && evts[0].Path != "/pool/data/file.txt" {
		t.Errorf("wrong path returned: %s", evts[0].Path)
	}
}

func TestBuffer_QueryMultiplePrefixesOR(t *testing.T) {
	b := events.NewBuffer(100)
	now := time.Now()
	b.Add(makeEvent("/pool/data/file.txt", now))
	b.Add(makeEvent("/tank/shared/file.dat", now))
	b.Add(makeEvent("/unrelated/path", now))

	evts := b.Query(now, time.Minute, []string{"/pool/", "/tank/"})
	if len(evts) != 2 {
		t.Errorf("OR prefixes: expected 2, got %d: %v", len(evts), evts)
	}
}

func TestBuffer_QueryEmptyPrefixSliceReturnsNothing(t *testing.T) {
	// An empty prefix slice means the inner loop never runs, so no event matches.
	b := events.NewBuffer(100)
	now := time.Now()
	b.Add(makeEvent("/data/file", now))

	evts := b.Query(now, time.Minute, []string{})
	if len(evts) != 0 {
		t.Errorf("empty prefix slice: expected 0, got %d", len(evts))
	}
}

func TestBuffer_QueryNilPrefixSliceReturnsNothing(t *testing.T) {
	b := events.NewBuffer(100)
	now := time.Now()
	b.Add(makeEvent("/data/file", now))

	evts := b.Query(now, time.Minute, nil)
	if len(evts) != 0 {
		t.Errorf("nil prefix slice: expected 0, got %d", len(evts))
	}
}

func TestBuffer_QueryEmptyStringPrefixMatchesAll(t *testing.T) {
	// strings.HasPrefix(anything, "") == true, so "" prefix matches every path.
	b := events.NewBuffer(100)
	now := time.Now()
	b.Add(makeEvent("/data/file", now))
	b.Add(makeEvent("/other/file", now))

	evts := b.Query(now, time.Minute, []string{""})
	if len(evts) != 2 {
		t.Errorf("empty-string prefix: expected 2 (matches all), got %d", len(evts))
	}
}

// TestBuffer_QueryPrefixNoFalsePositive guards against "/tank" matching "/tankdata/...".
// strings.HasPrefix uses exact byte prefix, so "/tankdata" DOES start with "/tank".
// This test documents the actual behaviour so callers know to use trailing slashes.
func TestBuffer_QueryPrefixMatchIsExactHasPrefix(t *testing.T) {
	b := events.NewBuffer(100)
	now := time.Now()
	b.Add(makeEvent("/tank/real/file.txt", now))
	b.Add(makeEvent("/tankdata/file.txt", now)) // shares prefix "/tank"

	evts := b.Query(now, time.Minute, []string{"/tank"})
	// Both paths have prefix "/tank"; callers should use "/tank/" to be specific.
	if len(evts) != 2 {
		t.Errorf("prefix /tank matches /tankdata too — use /tank/ to avoid: got %d, want 2", len(evts))
	}
}

// --- Query: wrap-around (head pointer past the end) ---

func TestBuffer_QueryWrapAround(t *testing.T) {
	b := events.NewBuffer(3)
	base := time.Unix(1000, 0)
	// Add 5 events to a cap-3 buffer; only the last 3 survive.
	for i := range 5 {
		b.Add(makeEvent(fmt.Sprintf("/data/f%d", i), base.Add(time.Duration(i)*time.Second)))
	}
	evts := b.Query(base.Add(4*time.Second), 10*time.Second, []string{"/data/"})
	if len(evts) != 3 {
		t.Errorf("wrap-around: expected 3, got %d", len(evts))
	}
	for _, e := range evts {
		if e.Path == "/data/f0" || e.Path == "/data/f1" {
			t.Errorf("overwritten event %q should not be present", e.Path)
		}
	}
}

func TestBuffer_OldestEventOverwritten(t *testing.T) {
	b := events.NewBuffer(3)
	base := time.Unix(1000, 0)
	b.Add(makeEvent("/data/a", base))
	b.Add(makeEvent("/data/b", base.Add(time.Second)))
	b.Add(makeEvent("/data/c", base.Add(2*time.Second)))
	b.Add(makeEvent("/data/d", base.Add(3*time.Second))) // overwrites /data/a

	evts := b.Query(base.Add(2*time.Second), 10*time.Second, []string{"/data/"})
	if len(evts) != 3 {
		t.Fatalf("expected 3 after overwrite, got %d", len(evts))
	}
	for _, e := range evts {
		if e.Path == "/data/a" {
			t.Error("oldest /data/a should have been overwritten")
		}
	}
}

// --- Event field preservation ---

func TestBuffer_EventFieldsPreserved(t *testing.T) {
	b := events.NewBuffer(10)
	at := time.Unix(1234567890, 0)
	e := events.Event{
		Process:       "myprocess",
		PID:           12345,
		ContainerID:   "abc123def456",
		ContainerName: "my-container",
		Path:          "/data/important.log",
		At:            at,
	}
	b.Add(e)

	evts := b.Query(at, time.Minute, []string{"/data/"})
	if len(evts) != 1 {
		t.Fatalf("expected 1 event, got %d", len(evts))
	}
	got := evts[0]
	if got.Process != e.Process {
		t.Errorf("Process: got %q, want %q", got.Process, e.Process)
	}
	if got.PID != e.PID {
		t.Errorf("PID: got %d, want %d", got.PID, e.PID)
	}
	if got.ContainerID != e.ContainerID {
		t.Errorf("ContainerID: got %q, want %q", got.ContainerID, e.ContainerID)
	}
	if got.ContainerName != e.ContainerName {
		t.Errorf("ContainerName: got %q, want %q", got.ContainerName, e.ContainerName)
	}
	if got.Path != e.Path {
		t.Errorf("Path: got %q, want %q", got.Path, e.Path)
	}
	if !got.At.Equal(e.At) {
		t.Errorf("At: got %v, want %v", got.At, e.At)
	}
}

// --- Drain: sequence cursor ---

func TestBuffer_DrainAssignsMonotonicSeq(t *testing.T) {
	b := events.NewBuffer(10)
	now := time.Now()
	for range 3 {
		b.Add(makeEvent("/data/file", now))
	}
	evts, next := b.Drain(0, nil)
	if len(evts) != 3 {
		t.Fatalf("expected 3 events, got %d", len(evts))
	}
	for i, e := range evts {
		if e.Seq != uint64(i+1) {
			t.Errorf("event %d: Seq = %d, want %d", i, e.Seq, i+1)
		}
	}
	if next != 3 {
		t.Errorf("next_seq = %d, want 3", next)
	}
}

func TestBuffer_DrainSinceCursorReturnsOnlyNewer(t *testing.T) {
	b := events.NewBuffer(10)
	now := time.Now()
	for range 5 {
		b.Add(makeEvent("/data/file", now))
	}
	// Drain from cursor 2: expect seq 3,4,5.
	evts, next := b.Drain(2, nil)
	if len(evts) != 3 {
		t.Fatalf("expected 3 events after cursor 2, got %d", len(evts))
	}
	if evts[0].Seq != 3 || evts[2].Seq != 5 {
		t.Errorf("expected seq 3..5, got %d..%d", evts[0].Seq, evts[2].Seq)
	}
	if next != 5 {
		t.Errorf("next_seq = %d, want 5", next)
	}
}

func TestBuffer_DrainOrderedOldestFirst(t *testing.T) {
	b := events.NewBuffer(10)
	base := time.Unix(1000, 0)
	for i := range 4 {
		b.Add(makeEvent(fmt.Sprintf("/data/f%d", i), base.Add(time.Duration(i)*time.Second)))
	}
	evts, _ := b.Drain(0, nil)
	for i := 1; i < len(evts); i++ {
		if evts[i].Seq <= evts[i-1].Seq {
			t.Errorf("not oldest-first: seq[%d]=%d <= seq[%d]=%d", i, evts[i].Seq, i-1, evts[i-1].Seq)
		}
	}
}

func TestBuffer_DrainCursorAdvancesPastFilteredEvents(t *testing.T) {
	// next_seq must advance past events the path filter excluded, so the caller
	// never re-scans them on the next drain.
	b := events.NewBuffer(10)
	now := time.Now()
	b.Add(makeEvent("/pool/keep", now))  // seq 1, matches
	b.Add(makeEvent("/other/skip", now)) // seq 2, filtered out
	b.Add(makeEvent("/pool/keep2", now)) // seq 3, matches

	evts, next := b.Drain(0, []string{"/pool/"})
	if len(evts) != 2 {
		t.Fatalf("expected 2 matched events, got %d", len(evts))
	}
	if next != 3 {
		t.Errorf("next_seq should advance past filtered event to 3, got %d", next)
	}
}

func TestBuffer_DrainEmptyReturnsCursorUnchanged(t *testing.T) {
	b := events.NewBuffer(10)
	now := time.Now()
	b.Add(makeEvent("/data/a", now))
	_, next := b.Drain(0, nil)
	evts, next2 := b.Drain(next, nil)
	if len(evts) != 0 {
		t.Errorf("expected no new events, got %d", len(evts))
	}
	if next2 != next {
		t.Errorf("cursor should be unchanged when nothing new: got %d, want %d", next2, next)
	}
}

func TestBuffer_DrainReturnsNonNilSlice(t *testing.T) {
	b := events.NewBuffer(10)
	evts, _ := b.Drain(0, nil)
	if evts == nil {
		t.Error("Drain returned nil; callers get JSON null instead of []")
	}
}

func TestBuffer_DrainSurvivesWrapAround(t *testing.T) {
	// Seq keeps climbing even as slots are overwritten; draining from a low
	// cursor returns only the events still resident, oldest-first.
	b := events.NewBuffer(3)
	now := time.Now()
	for range 5 {
		b.Add(makeEvent("/data/file", now))
	}
	evts, next := b.Drain(0, nil)
	if len(evts) != 3 {
		t.Fatalf("expected 3 resident events, got %d", len(evts))
	}
	if evts[0].Seq != 3 || evts[2].Seq != 5 {
		t.Errorf("expected resident seq 3..5, got %d..%d", evts[0].Seq, evts[2].Seq)
	}
	if next != 5 {
		t.Errorf("next_seq = %d, want 5", next)
	}
}

// --- Dropped counter ---

func TestBuffer_DroppedStartsZero(t *testing.T) {
	b := events.NewBuffer(3)
	if b.Dropped() != 0 {
		t.Errorf("Dropped() = %d, want 0", b.Dropped())
	}
}

func TestBuffer_DroppedCountsUndrainedEvictions(t *testing.T) {
	b := events.NewBuffer(3)
	now := time.Now()
	for range 3 {
		b.Add(makeEvent("/data/file", now))
	}
	b.Drain(0, nil)                     // reads seq 1..3
	b.Add(makeEvent("/data/file", now)) // evicts drained seq 1
	if b.Dropped() != 0 {
		t.Fatalf("Dropped() = %d after evicting a drained event, want 0", b.Dropped())
	}
	for range 4 {
		b.Add(makeEvent("/data/file", now)) // evicts 2, 3 (drained), then 4, 5 (not)
	}
	if b.Dropped() != 2 {
		t.Errorf("Dropped() = %d, want 2", b.Dropped())
	}
}

// The ring is full in steady state, so without a drainer an eviction is not a loss.
func TestBuffer_DroppedIgnoresEvictionsWithNoDrainer(t *testing.T) {
	b := events.NewBuffer(3)
	now := time.Now()
	for range 10 {
		b.Add(makeEvent("/data/file", now))
	}
	if b.Dropped() != 0 {
		t.Errorf("Dropped() = %d with no drainer, want 0", b.Dropped())
	}
}

func TestBuffer_DrainKeepingPaceDropsNothing(t *testing.T) {
	b := events.NewBuffer(3)
	now := time.Now()
	var cursor uint64
	for range 20 {
		b.Add(makeEvent("/data/file", now))
		b.Add(makeEvent("/other/file", now))
		_, cursor = b.Drain(cursor, []string{"/data"})
	}
	if b.Dropped() != 0 {
		t.Errorf("Dropped() = %d while draining every 2 adds into a 3-slot ring, want 0", b.Dropped())
	}
}

// --- Concurrency ---

func TestBuffer_ConcurrentAddAndQuery(t *testing.T) {
	const goroutines = 200
	b := events.NewBuffer(goroutines)
	now := time.Now()
	var wg sync.WaitGroup

	for range goroutines {
		wg.Add(2)
		go func() {
			defer wg.Done()
			b.Add(makeEvent("/data/file", now))
		}()
		go func() {
			defer wg.Done()
			b.Query(now, time.Minute, []string{"/data/"})
		}()
	}
	wg.Wait()

	if b.Count() != goroutines {
		t.Errorf("expected Count()=%d after %d concurrent adds, got %d", goroutines, goroutines, b.Count())
	}
}

func TestBuffer_ConcurrentCountAndCapacity(t *testing.T) {
	b := events.NewBuffer(500)
	now := time.Now()
	var wg sync.WaitGroup

	for range 100 {
		wg.Go(func() {
			b.Add(makeEvent("/x", now))
			_ = b.Count()
			_ = b.Capacity()
		})
	}
	wg.Wait()
}

// After a probe restart core still holds the old process's cursor.
func TestBuffer_DrainFromAStaleCursorResumesFromNow(t *testing.T) {
	b := events.NewBuffer(3)
	now := time.Now()
	for range 2 {
		b.Add(makeEvent("/data/file", now))
	}
	drained, next := b.Drain(5000, nil)
	if len(drained) != 0 || next != 2 {
		t.Fatalf("stale cursor: drained %d, next %d; want 0, 2", len(drained), next)
	}
	b.Add(makeEvent("/data/file", now))
	if drained, _ := b.Drain(next, nil); len(drained) != 1 {
		t.Fatalf("an event after the resume was not drained: %d", len(drained))
	}
	for range 4 {
		b.Add(makeEvent("/data/file", now))
	}
	if b.Dropped() != 1 {
		t.Errorf("Dropped() = %d after a stale cursor, want 1 (seq 4 was never drained)", b.Dropped())
	}
}

func TestBuffer_OverflowsCountedApartFromDrops(t *testing.T) {
	b := events.NewBuffer(10)
	b.NoteOverflow()
	b.NoteOverflow()
	if got := b.Overflows(); got != 2 {
		t.Errorf("Overflows() = %d, want 2", got)
	}
	if got := b.Dropped(); got != 0 {
		t.Errorf("Dropped() = %d, want 0: an overflow lost events before the ring", got)
	}
}
