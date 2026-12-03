package capture

import (
	"slices"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events"
)

// listingWindow matches core's default sample interval, so a scan reaches each
// drain as about one event per process and mount.
const listingWindow = 10 * time.Second

type listingKey struct {
	pid   int
	mount mountKey
}

type listing struct {
	// ident is resolved on the first read: a scanner can exit before its last batch.
	ident     events.Event
	path      string
	dirs      int
	lastAt    time.Time
	emittedAt time.Time
}

// listings turns directory reads into "list" events: the first read of a
// process on a mount at once, since it may be what woke the pool, then one
// event per listingWindow counting the reads since the last.
type listings struct {
	window time.Duration
	open   map[listingKey]*listing
}

func newListings(window time.Duration) *listings {
	return &listings{window: window, open: map[listingKey]*listing{}}
}

// needsPath reports whether the next read for key is the one its event names.
func (l *listings) needsPath(key listingKey) bool {
	entry := l.open[key]
	return entry == nil || entry.dirs == 0
}

// add records a read, returning the event to buffer now when it is key's first.
func (l *listings) add(key listingKey, path string, now time.Time, identify func() events.Event) (events.Event, bool) {
	entry := l.open[key]
	if entry == nil {
		first := identify()
		first.Op, first.Path, first.At, first.Dirs = "list", path, now, 1
		l.open[key] = &listing{ident: first, lastAt: now, emittedAt: now}
		return first, true
	}
	if entry.dirs == 0 {
		entry.path = path
	}
	entry.dirs++
	entry.lastAt = now
	return events.Event{}, false
}

// due returns the batches whose window has run, oldest first, and forgets
// listings with no read for a whole window: their next read emits at once.
func (l *listings) due(now time.Time) []events.Event {
	var batches []events.Event
	for key, entry := range l.open {
		if now.Sub(entry.emittedAt) < l.window {
			continue
		}
		if entry.dirs == 0 {
			if now.Sub(entry.lastAt) >= l.window {
				delete(l.open, key)
			}
			continue
		}
		batch := entry.ident
		batch.Path, batch.At, batch.Dirs = entry.path, entry.lastAt, entry.dirs
		batches = append(batches, batch)
		entry.path, entry.dirs, entry.emittedAt = "", 0, now
	}
	slices.SortFunc(batches, func(a, b events.Event) int { return a.At.Compare(b.At) })
	return batches
}
