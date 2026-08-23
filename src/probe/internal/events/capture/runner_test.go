package capture

import (
	"io"
	"log/slog"
	"reflect"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/events"
)

func TestDiffPaths(t *testing.T) {
	tests := []struct {
		name              string
		previous, current []string
		added, removed    []string
	}{
		{name: "unchanged", previous: []string{"/mnt/tank"}, current: []string{"/mnt/tank"}},
		{
			name:    "dataset mounted",
			current: []string{"/mnt/tank", "/mnt/tank/media"},
			added:   []string{"/mnt/tank", "/mnt/tank/media"},
		},
		{
			name:     "dataset unmounted",
			previous: []string{"/mnt/tank", "/mnt/tank/media"},
			current:  []string{"/mnt/tank"},
			removed:  []string{"/mnt/tank/media"},
		},
		{
			name:     "pool swapped",
			previous: []string{"/mnt/tank"},
			current:  []string{"/mnt/pool2"},
			added:    []string{"/mnt/pool2"},
			removed:  []string{"/mnt/tank"},
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			added, removed := diffPaths(tc.previous, tc.current)
			if !reflect.DeepEqual(added, tc.added) {
				t.Errorf("added = %v, want %v", added, tc.added)
			}
			if !reflect.DeepEqual(removed, tc.removed) {
				t.Errorf("removed = %v, want %v", removed, tc.removed)
			}
		})
	}
}

func runnerWithRediscover(rediscover func() map[string]string, table map[string]string) *Runner {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	return NewRunner(events.NewBuffer(10), table, rediscover, nil, log)
}

func TestSyncMountTableInstallsNewTable(t *testing.T) {
	discovered := map[string]string{"/mnt/tank": "tank", "/mnt/tank/media": "tank/media"}
	r := runnerWithRediscover(
		func() map[string]string { return discovered },
		map[string]string{"/mnt/tank": "tank", "/mnt/tank/old": "tank/old"},
	)

	added, removed := r.syncMountTable()
	if !reflect.DeepEqual(added, []string{"/mnt/tank/media"}) {
		t.Errorf("added = %v, want [/mnt/tank/media]", added)
	}
	if !reflect.DeepEqual(removed, []string{"/mnt/tank/old"}) {
		t.Errorf("removed = %v, want [/mnt/tank/old]", removed)
	}
	if mt := r.MountTable(); mt["/mnt/tank/media"] != "tank/media" || len(mt) != 2 {
		t.Errorf("MountTable() = %v, want the rediscovered table", mt)
	}
}

// A failed `zfs mount -j` and a genuinely empty mount table are the same value
// here, so an empty result must never drop the paths already being watched.
func TestSyncMountTableKeepsPathsWhenDiscoveryEmpty(t *testing.T) {
	table := map[string]string{"/mnt/tank": "tank"}
	for _, result := range []map[string]string{nil, {}} {
		r := runnerWithRediscover(func() map[string]string { return result }, table)
		added, removed := r.syncMountTable()
		if added != nil || removed != nil {
			t.Errorf("empty discovery: added = %v, removed = %v, want no changes", added, removed)
		}
		if paths := r.WatchPaths(); !reflect.DeepEqual(paths, []string{"/mnt/tank"}) {
			t.Errorf("empty discovery: WatchPaths() = %v, want the previous paths", paths)
		}
	}
}

func TestSyncMountTableWithoutRediscover(t *testing.T) {
	r := runnerWithRediscover(nil, map[string]string{"/mnt/tank": "tank"})
	if added, removed := r.syncMountTable(); added != nil || removed != nil {
		t.Errorf("nil rediscover: added = %v, removed = %v, want no changes", added, removed)
	}
}
