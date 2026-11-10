package capture

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/events"
	"github.com/justo/spinwatch/src/probe/internal/mounttable"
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
			current: []string{"/mnt/tank", "/mnt/tank/shared"},
			added:   []string{"/mnt/tank", "/mnt/tank/shared"},
		},
		{
			name:     "dataset unmounted",
			previous: []string{"/mnt/tank", "/mnt/tank/shared"},
			current:  []string{"/mnt/tank"},
			removed:  []string{"/mnt/tank/shared"},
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
	discovered := map[string]string{"/mnt/tank": "tank", "/mnt/tank/shared": "tank/shared"}
	r := runnerWithRediscover(
		func() map[string]string { return discovered },
		map[string]string{"/mnt/tank": "tank", "/mnt/tank/old": "tank/old"},
	)

	added, removed := r.syncMountTable()
	if !reflect.DeepEqual(added, []string{"/mnt/tank/shared"}) {
		t.Errorf("added = %v, want [/mnt/tank/shared]", added)
	}
	if !reflect.DeepEqual(removed, []string{"/mnt/tank/old"}) {
		t.Errorf("removed = %v, want [/mnt/tank/old]", removed)
	}
	if mt := r.MountTable(); mt["/mnt/tank/shared"] != "tank/shared" || len(mt) != 2 {
		t.Errorf("MountTable() = %v, want the rediscovered table", mt)
	}
}

// An empty result may be an unreadable mount table, so it must not drop paths.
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

// Core sends an unchanged set without a resync, so one landing on an empty
// rediscovery must still apply or the pool stays as it was.
func TestExcludePoolsAppliesWhenDiscoveryEmpty(t *testing.T) {
	table := map[string]string{"/mnt/tank": "tank", "/mnt/pool2": "pool2"}
	r := runnerWithRediscover(func() map[string]string { return nil }, table)

	r.ExcludePools(map[string]bool{"pool2": true})
	if _, removed := r.syncMountTable(); !reflect.DeepEqual(removed, []string{"/mnt/pool2"}) {
		t.Errorf("removed = %v, want /mnt/pool2 excluded despite empty discovery", removed)
	}
	r.ExcludePools(nil)
	if added, _ := r.syncMountTable(); !reflect.DeepEqual(added, []string{"/mnt/pool2"}) {
		t.Errorf("added = %v, want /mnt/pool2 watched again despite empty discovery", added)
	}
}

func TestSyncMountTableWithoutRediscover(t *testing.T) {
	r := runnerWithRediscover(nil, map[string]string{"/mnt/tank": "tank"})
	if added, removed := r.syncMountTable(); added != nil || removed != nil {
		t.Errorf("nil rediscover: added = %v, removed = %v, want no changes", added, removed)
	}
}

func TestSetMonitorableFiltersWatchPathsNotMountTable(t *testing.T) {
	table := map[string]string{"/mnt/tank": "tank", "/mnt/tank/media": "tank/media", "/mnt/apps": "apps"}
	r := runnerWithRediscover(nil, table)
	r.SetMonitorable(func() map[string]bool { return map[string]bool{"tank": true} })

	if paths := r.WatchPaths(); !reflect.DeepEqual(paths, []string{"/mnt/tank", "/mnt/tank/media"}) {
		t.Errorf("WatchPaths() = %v, want only the monitorable pool", paths)
	}
	if mt := r.MountTable(); len(mt) != 3 {
		t.Errorf("MountTable() = %v, want every dataset kept for /info", mt)
	}
}

func TestExcludePoolsRemovesPathsOnResync(t *testing.T) {
	table := map[string]string{"/mnt/tank": "tank", "/mnt/pool2": "pool2"}
	r := runnerWithRediscover(func() map[string]string { return table }, table)

	r.ExcludePools(map[string]bool{"pool2": true})
	select {
	case <-r.resync:
	default:
		t.Fatal("ExcludePools with a new set did not request a resync")
	}
	added, removed := r.syncMountTable()
	if added != nil || !reflect.DeepEqual(removed, []string{"/mnt/pool2"}) {
		t.Errorf("added = %v, removed = %v, want /mnt/pool2 removed", added, removed)
	}

	r.ExcludePools(map[string]bool{"pool2": true})
	select {
	case <-r.resync:
		t.Error("ExcludePools with the same set requested a resync")
	default:
	}

	r.ExcludePools(nil)
	<-r.resync
	if added, _ := r.syncMountTable(); !reflect.DeepEqual(added, []string{"/mnt/pool2"}) {
		t.Errorf("added = %v, want /mnt/pool2 watched again once switched back on", added)
	}
}

func TestTranslateUsesWatchedHostMountRoots(t *testing.T) {
	const whole = "63 35 0:54 / /mnt/pool1 rw - zfs pool1 rw\n"
	cases := []struct {
		name, alias, raw, want string
		watched                []string
		pid                    int
		mntID                  uint64
		placed                 bool
	}{
		{"unwatched alias, container writer", "80 35 0:54 / /srv rw - zfs pool1 rw\n",
			"/x/file.txt", "/mnt/pool1/file.txt", []string{"/mnt/pool1"}, 4242, 746, true},
		{"unwatched alias, host writer", "80 35 0:54 / /srv rw - zfs pool1 rw\n",
			"/mnt/pool1/file.txt", "/mnt/pool1/file.txt", []string{"/mnt/pool1"}, 1, 63, true},
		{"subdirectory alias", "80 35 0:54 /sw454dir /mnt/a rw - zfs pool1 rw\n",
			"/y/file.txt", "/mnt/a/file.txt", []string{"/mnt/pool1", "/mnt/a"}, 4242, 748, true},
		{"alias root itself", "80 35 0:54 /sw454dir /mnt/a rw - zfs pool1 rw\n",
			"/y", "/mnt/a", []string{"/mnt/a"}, 4242, 748, true},
		{"outside partial alias", "80 35 0:54 /sw454dir /mnt/a rw - zfs pool1 rw\n",
			"/x/other/file.txt", "/mnt/pool1/other/file.txt", []string{"/mnt/pool1", "/mnt/a"}, 4242, 746, true},
		{"alias root prefix collision", "80 35 0:54 /sw454dir /mnt/a rw - zfs pool1 rw\n",
			"/x/sw454directory/file.txt", "/mnt/pool1/sw454directory/file.txt", []string{"/mnt/pool1", "/mnt/a"}, 4242, 746, true},
		{"outside the only watched root", "80 35 0:54 /sw454dir /mnt/a rw - zfs pool1 rw\n",
			"/x/other/file.txt", "/x/other/file.txt", []string{"/mnt/a"}, 4242, 746, false},
		{"stacked roots of the same dataset", "80 35 0:54 /other /mnt/a rw - zfs pool1 rw\n81 80 0:54 /sw454dir /mnt/a rw - zfs pool1 rw\n",
			"/y/file.txt", "/mnt/a/file.txt", []string{"/mnt/a"}, 4242, 748, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			info := whole + tc.alias
			mounts, err := mounttable.Parse(strings.NewReader(info))
			if err != nil {
				t.Fatal(err)
			}
			table := mounttable.Visible(mounts, "zfs")
			r := runnerWithRediscover(func() map[string]string { return table }, table)
			r.mountinfoPath = filepath.Join(t.TempDir(), "mountinfo")
			if err := os.WriteFile(r.mountinfoPath, []byte(info), 0o600); err != nil {
				t.Fatal(err)
			}
			r.SetOwnMounts(func() (map[string]string, error) {
				own := make(map[string]string)
				for _, p := range tc.watched {
					own[p] = table[p]
				}
				return own, nil
			})
			h, _, _, _ := newCaptureHostPaths(t)
			got, ok := h.translate(tc.pid, uniqueMount(1000, tc.mntID), tc.raw, r.byDataset, "zfs")
			if got != tc.want || ok != tc.placed {
				t.Fatalf("translate(%q) = %q, %v; want %q, %v", tc.raw, got, ok, tc.want, tc.placed)
			}
			if !ok {
				return
			}
			now := time.Now()
			r.buf.Add(events.Event{Path: got, At: now})
			if matches := r.buf.Query(now, time.Minute, r.WatchPaths()); len(matches) != 1 {
				t.Fatalf("translated event %q disappeared from watch paths %v", got, r.WatchPaths())
			}
			if err := os.Remove(r.mountinfoPath); err != nil {
				t.Fatal(err)
			}
			r.syncMountTable()
			if got, ok := h.translate(tc.pid, uniqueMount(1000, tc.mntID), tc.raw, r.byDataset, "zfs"); !ok || got != tc.want {
				t.Fatalf("failed mount read lost known roots: translate = %q, %v; want %q", got, ok, tc.want)
			}
			r.ExcludePools(map[string]bool{"pool1": true})
			r.syncMountTable()
			if got, ok := h.translate(tc.pid, uniqueMount(1000, tc.mntID), tc.raw, r.byDataset, "zfs"); ok || got != tc.raw {
				t.Fatalf("excluded pool translated to %q, %v after a failed mount read", got, ok)
			}
			r.ExcludePools(nil)
			r.syncMountTable()
			if got, ok := h.translate(tc.pid, uniqueMount(1000, tc.mntID), tc.raw, r.byDataset, "zfs"); !ok || got != tc.want {
				t.Fatalf("re-enabled pool lost known roots: translate = %q, %v; want %q", got, ok, tc.want)
			}
		})
	}
}
