package txg

import (
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"
)

// ring renders a txgs kstat holding committed txgs from..to, each writing what
// `written` gives it, in the column layout of test/hostsim/testdata/txgs.
func ring(from, to uint64, written map[uint64]uint64) string {
	var b strings.Builder
	b.WriteString("39 0 0x01 -1 0 0 0\ntxg      birth            state ndirty       nread        nwritten\n")
	for txg := from; txg <= to; txg++ {
		fmt.Fprintf(&b, "%d  %d  C  0  0  %d\n", txg, txg*1000, written[txg])
	}
	fmt.Fprintf(&b, "%d  %d  O  0  0  0\n", to+1, (to+1)*1000)
	return b.String()
}

func coverageSensor(kstat *string) (*Sensor, *Store) {
	store := NewStore(10)
	s := NewSensor(store, func() []string { return []string{"tank"} }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.readFn = func(string) (string, error) {
		if *kstat == "" {
			return "", errors.New("read failed")
		}
		return *kstat, nil
	}
	return s, store
}

func wantCoverage(t *testing.T, store *Store, after, through uint64) {
	t.Helper()
	if got := store.Coverage("tank"); got != (Coverage{Pool: "tank", AfterTxg: after, ThroughTxg: through}) {
		t.Fatalf("coverage = %+v, want (%d, %d]", got, after, through)
	}
}

func TestSensor_CoversIdleTxgsBetweenOverlappingReads(t *testing.T) {
	kstat := ring(480, 490, nil)
	s, store := coverageSensor(&kstat)
	s.sample()
	wantCoverage(t, store, 490, 490)

	kstat = ring(485, 495, map[uint64]uint64{492: 4096})
	s.sample()
	wantCoverage(t, store, 490, 495)
	samples := store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute))
	if len(samples) != 1 || samples[0].Txg != 492 {
		t.Fatalf("samples = %+v, want only the write-bearing txg 492", samples)
	}

	kstat = ""
	s.sample()
	wantCoverage(t, store, 490, 495)
}

func TestSensor_RestartsCoverageWhenReadsCannotBeJoined(t *testing.T) {
	for name, next := range map[string]func(*Sensor) string{
		"stale read": func(s *Sensor) string {
			s.lastRead["tank"] = time.Now().Add(-2 * maxCoverageGap)
			return ring(490, 500, nil)
		},
		"ring overflowed": func(*Sensor) string { return ring(497, 500, nil) },
	} {
		t.Run(name, func(t *testing.T) {
			kstat := ring(480, 490, nil)
			s, store := coverageSensor(&kstat)
			s.sample()
			kstat = ring(485, 495, nil)
			s.sample()
			kstat = next(s)
			s.sample()
			wantCoverage(t, store, 500, 500)
		})
	}
}

func TestSensor_PoolRecreatedUnderTheSameNameStartsOver(t *testing.T) {
	kstat := ring(480, 490, nil)
	s, store := coverageSensor(&kstat)
	s.sample()
	kstat = ring(485, 495, nil)
	s.sample()

	kstat = ring(1, 10, nil)
	s.sample()
	wantCoverage(t, store, 10, 10)
	kstat = ring(5, 15, map[uint64]uint64{12: 4096})
	s.sample()
	wantCoverage(t, store, 10, 15)
	if samples := store.Query("tank", time.Now().Add(-time.Minute), time.Now().Add(time.Minute)); len(samples) != 1 ||
		samples[0].Txg != 12 {
		t.Fatalf("samples = %+v, want txg 12 recorded on the new pool", samples)
	}
}

func TestStore_EvictionUncoversTheEvictedTxg(t *testing.T) {
	store := NewStore(2)
	store.Cover("tank", 10, false)
	store.Add(Sample{Pool: "tank", Txg: 11, Nwritten: 1})
	store.Add(Sample{Pool: "tank", Txg: 12, Nwritten: 1})
	store.Cover("tank", 13, true)
	wantCoverage(t, store, 10, 13)
	store.Add(Sample{Pool: "tank", Txg: 13, Nwritten: 1})
	wantCoverage(t, store, 11, 13)
	if got := store.Coverage("pool2"); got != (Coverage{Pool: "pool2"}) {
		t.Fatalf("unknown pool coverage = %+v, want empty", got)
	}
}
