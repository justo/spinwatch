package ebpf

import (
	"testing"
	"time"
)

func TestReadAnchorKeepsTheMidpointOfItsMonotonicBracket(t *testing.T) {
	readings := []uint64{1_000, 1_400}
	mono := func() uint64 { v := readings[0]; readings = readings[1:]; return v }
	wall := time.Unix(50, 0)
	a := readAnchor(mono, func() time.Time { return wall })
	if a.mono != 1_200 || !a.wall.Equal(wall) {
		t.Errorf("anchor = %+v, want mono 1200 at %v", a, wall)
	}
}

func TestReadAnchorReadsAgainAfterLosingTheCPU(t *testing.T) {
	const ms = uint64(time.Millisecond)
	for _, tt := range []struct {
		name     string
		readings []uint64
		wantMono uint64
		wantWall int64
	}{
		{"one split bracket", []uint64{0, 80 * ms, 90 * ms, 90*ms + 200}, 90*ms + 100, 2},
		{"never tight", []uint64{0, 9 * ms, 10 * ms, 17 * ms, 20 * ms, 22 * ms, 30 * ms, 38 * ms, 40 * ms, 46 * ms}, 21 * ms, 3},
	} {
		t.Run(tt.name, func(t *testing.T) {
			readings, reads := tt.readings, int64(0)
			mono := func() uint64 { v := readings[0]; readings = readings[1:]; return v }
			now := func() time.Time { reads++; return time.Unix(reads, 0) }
			if a := readAnchor(mono, now); a.mono != tt.wantMono || a.wall.Unix() != tt.wantWall {
				t.Errorf("anchor = %d at reading %d, want %d at reading %d", a.mono, a.wall.Unix(), tt.wantMono, tt.wantWall)
			}
		})
	}
}

func TestWallOfMapsKernelTimesThroughTheAnchor(t *testing.T) {
	a := anchor{mono: 10 * uint64(time.Second), wall: time.Unix(1_000, 0)}
	if got := a.wallOf(9*uint64(time.Second) + 250_000_000); !got.Equal(time.Unix(999, 250_000_000)) {
		t.Errorf("earlier event: %v", got)
	}
	if got := a.wallOf(11 * uint64(time.Second)); !got.Equal(time.Unix(1_001, 0)) {
		t.Errorf("later event: %v", got)
	}
	if got := a.wallOf(0); !got.IsZero() {
		t.Errorf("no event: %v, want the zero time", got)
	}
}
