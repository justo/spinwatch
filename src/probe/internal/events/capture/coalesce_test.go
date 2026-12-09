package capture

import (
	"fmt"
	"testing"
	"time"
)

// record mirrors the capture path: has, then add on a first sighting.
func record(c *coalescer, key coalesceKey, at time.Time) bool {
	if c.has(key, at) {
		return false
	}
	c.add(key)
	return true
}

func TestCoalescer(t *testing.T) {
	base := time.Unix(1_000_000, 0)
	dataset := mountKey{id: 1, unique: true}
	other := mountKey{id: 2, unique: true}
	read := coalesceKey{pid: 10, mount: dataset, op: "read"}
	write := coalesceKey{pid: 10, mount: dataset, op: "write"}
	otherPID := coalesceKey{pid: 11, mount: dataset, op: "read"}
	otherMount := coalesceKey{pid: 10, mount: other, op: "read"}

	type step struct {
		key   coalesceKey
		after time.Duration
		want  bool
	}
	cases := map[string][]step{
		"interleaved pids": {
			{read, 0, true}, {otherPID, 1, true}, {read, 2, false}, {otherPID, 3, false}, {read, 4, false},
		},
		"one pid, two mounts": {
			{read, 0, true}, {otherMount, 1, true}, {read, 2, false}, {otherMount, 3, false},
		},
		"read and write": {
			{read, 0, true}, {write, 1, true}, {read, 2, false}, {write, 3, false},
		},
		"wall-clock second boundary, not elapsed time": {
			{read, 900 * time.Millisecond, true},
			{read, 999 * time.Millisecond, false},
			{read, time.Second, true},
			{read, 1999 * time.Millisecond, false},
			{read, 2 * time.Second, true},
		},
		"clock stepped back": {
			{read, 5 * time.Second, true}, {read, 0, true}, {read, 1, false},
		},
		"unreadable mount id keys by path": {
			{coalesceKey{pid: 10, path: "/mnt/tank/a", op: "read"}, 0, true},
			{coalesceKey{pid: 10, path: "/mnt/tank/b", op: "read"}, 1, true},
			{coalesceKey{pid: 10, path: "/mnt/tank/a", op: "read"}, 2, false},
		},
	}
	for name, steps := range cases {
		t.Run(name, func(t *testing.T) {
			var c coalescer
			for i, s := range steps {
				if got := record(&c, s.key, base.Add(s.after)); got != s.want {
					t.Errorf("step %d (%+v at +%s): recorded = %v, want %v", i, s.key, s.after, got, s.want)
				}
			}
		})
	}
}

func TestCoalescerHoldsOnlyTheCurrentSecond(t *testing.T) {
	var c coalescer
	for second := range 100 {
		at := time.Unix(int64(1_000_000+second), 0)
		for i := range 50 {
			record(&c, coalesceKey{pid: second*50 + i, path: fmt.Sprint(i), op: "read"}, at)
		}
		if len(c.keys) != 50 {
			t.Fatalf("second %d: holding %d keys, want 50", second, len(c.keys))
		}
	}
}
