package zfs

import (
	"slices"
	"strings"
	"sync"
	"time"
)

type SnapshotOp string

const (
	SnapshotCreate  SnapshotOp = "create"
	SnapshotDestroy SnapshotOp = "destroy"
)

// SnapshotBatch is a run of snapshot creations or destructions on one pool,
// collapsed as they arrive: a recursive snapshot or a retention prune posts one
// history_event per dataset, and storing those singly would let one prune evict
// everything else (#338).
type SnapshotBatch struct {
	Pool string     `json:"pool"`
	Op   SnapshotOp `json:"op"`
	// The deepest dataset holding every snapshot in the batch.
	Dataset string    `json:"dataset"`
	Names   []string  `json:"names"`
	Count   int       `json:"count"`
	Start   time.Time `json:"start"`
	End     time.Time `json:"end"`
}

// Snapshots are taken in one txg per call, and a prune destroys back to back,
// so a gap this long means a separate run.
const snapshotBatchGap = 10 * time.Second

const (
	maxBatchNames          = 8
	defaultSnapshotBatches = 1024
	// How far back an event looks for its batch: a periodic run interleaves one
	// create batch with one destroy batch per pool.
	snapshotMergeLookback = 8
)

// snapshotEvent reads a create or destroy out of a history_event. A dataset
// destroy carries no `@` and is not a snapshot.
func snapshotEvent(event Zevent) (op SnapshotOp, dataset, name string, ok bool) {
	if event.Class != "sysevent.fs.zfs.history_event" {
		return "", "", "", false
	}
	switch event.HistoryName {
	case "snapshot":
		op = SnapshotCreate
	case "destroy":
		op = SnapshotDestroy
	default:
		return "", "", "", false
	}
	dataset, name, ok = strings.Cut(event.HistoryDS, "@")
	if !ok || dataset == "" || name == "" {
		return "", "", "", false
	}
	return op, dataset, name, true
}

// SnapshotStore is a bounded ring of SnapshotBatches, safe for concurrent use.
type SnapshotStore struct {
	mu       sync.RWMutex
	items    []SnapshotBatch
	capacity int
	head     int
	count    int
}

func NewSnapshotStore(capacity int) *SnapshotStore {
	if capacity <= 0 {
		capacity = defaultSnapshotBatches
	}
	return &SnapshotStore{items: make([]SnapshotBatch, capacity), capacity: capacity}
}

func (s *SnapshotStore) add(pool string, op SnapshotOp, dataset, name string, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for age := range min(s.count, snapshotMergeLookback) {
		batch := &s.items[(s.head-1-age+s.capacity)%s.capacity]
		if batch.Pool != pool || batch.Op != op {
			continue
		}
		if at.Before(batch.Start.Add(-snapshotBatchGap)) || at.After(batch.End.Add(snapshotBatchGap)) {
			break
		}
		batch.merge(dataset, name, at)
		return
	}
	s.items[s.head] = SnapshotBatch{Pool: pool, Op: op, Dataset: dataset, Names: []string{name}, Count: 1, Start: at, End: at}
	s.head = (s.head + 1) % s.capacity
	if s.count < s.capacity {
		s.count++
	}
}

func (b *SnapshotBatch) merge(dataset, name string, at time.Time) {
	b.Count++
	b.Dataset = commonDataset(b.Dataset, dataset)
	if len(b.Names) < maxBatchNames && !slices.Contains(b.Names, name) {
		b.Names = append(b.Names, name)
	}
	if at.Before(b.Start) {
		b.Start = at
	}
	if at.After(b.End) {
		b.End = at
	}
}

// commonDataset is the deepest dataset both names sit under, compared by path
// component so tank/media never claims tank/mediaarchive.
func commonDataset(a, b string) string {
	as, bs := strings.Split(a, "/"), strings.Split(b, "/")
	n := 0
	for n < len(as) && n < len(bs) && as[n] == bs[n] {
		n++
	}
	return strings.Join(as[:n], "/")
}

// Query returns batches overlapping [from, to], newest first. An empty pool
// matches all pools.
func (s *SnapshotStore) Query(pool string, from, to time.Time) []SnapshotBatch {
	s.mu.RLock()
	defer s.mu.RUnlock()
	matches := make([]SnapshotBatch, 0)
	for age := range s.count {
		batch := s.items[(s.head-1-age+s.capacity)%s.capacity]
		if batch.End.Before(from) || batch.Start.After(to) {
			continue
		}
		if pool != "" && batch.Pool != pool {
			continue
		}
		batch.Names = slices.Clone(batch.Names)
		matches = append(matches, batch)
	}
	slices.SortStableFunc(matches, func(a, b SnapshotBatch) int { return b.Start.Compare(a.Start) })
	return matches
}

// SetSnapshots routes snapshot history events into store; without one they are
// ignored.
func (s *ZeventSensor) SetSnapshots(store *SnapshotStore) {
	s.snaps = store
}

func (s *ZeventSensor) observeSnapshot(event Zevent) {
	if s.snaps == nil || event.At.IsZero() || !slices.Contains(s.poolsFn(), event.Pool) {
		return
	}
	if op, dataset, name, ok := snapshotEvent(event); ok {
		s.snaps.add(event.Pool, op, dataset, name, event.At)
	}
}
