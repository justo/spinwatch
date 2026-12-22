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
