package diskstats

import (
	"sort"
	"sync"
	"time"
)

// Sample is one device's counters at one instant.
type Sample struct {
	Device   string    `json:"device"`
	At       time.Time `json:"at"`
	Counters Counters  `json:"counters"`
}

// Window is the work one device completed over a queried interval, with the
// bounds actually used — never the caller's, which may fall between samples.
type Window struct {
	Device string    `json:"device"`
	From   time.Time `json:"from"`
	To     time.Time `json:"to"`
	Delta  Delta     `json:"delta"`
}

// Spun reports whether the platter served a request in this window. A drive in
// standby answers false on every field, which is what makes the negative case
// evidence rather than an absence of data.
func (w Window) Spun() bool { return w.Delta.Any() }

// Store keeps a bounded per-device history of counter snapshots. Capacity is
// per device rather than shared, so a busy disk cannot evict a quiet one's
// history and leave its wakes unanswerable.
type Store struct {
	mu       sync.RWMutex
	capacity int
	series   map[string][]Sample
}

func NewStore(capacity int) *Store {
	if capacity < 2 {
		capacity = 2 // a delta needs two points
	}
	return &Store{capacity: capacity, series: map[string][]Sample{}}
}

func (s *Store) Add(sample Sample) {
	s.mu.Lock()
	defer s.mu.Unlock()
	series := append(s.series[sample.Device], sample)
	if len(series) > s.capacity {
		series = series[len(series)-s.capacity:]
	}
	s.series[sample.Device] = series
}

// Query returns each device's completed I/O across [from, to], bracketed by the
// last sample at or before each bound so a wake detected mid-interval measures
// against the counters as they stood before it.
func (s *Store) Query(from, to time.Time) []Window {
	s.mu.RLock()
	defer s.mu.RUnlock()

	out := make([]Window, 0, len(s.series))
	for device, series := range s.series {
		start, startOK := atOrBefore(series, from)
		end, endOK := atOrBefore(series, to)
		if !startOK || !endOK || !end.At.After(start.At) {
			continue // no pair of samples brackets this interval
		}
		out = append(out, Window{
			Device: device,
			From:   start.At,
			To:     end.At,
			Delta:  diff(start.Counters, end.Counters),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Device < out[j].Device })
	return out
}

// Latest is the most recent sample per device, for /metrics and diagnostics.
func (s *Store) Latest() []Sample {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Sample, 0, len(s.series))
	for _, series := range s.series {
		if len(series) > 0 {
			out = append(out, series[len(series)-1])
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Device < out[j].Device })
	return out
}

// atOrBefore finds the newest sample no later than t. Samples are appended in
// time order, so a reverse scan stops at the first match.
func atOrBefore(series []Sample, t time.Time) (Sample, bool) {
	for i := len(series) - 1; i >= 0; i-- {
		if !series[i].At.After(t) {
			return series[i], true
		}
	}
	return Sample{}, false
}
