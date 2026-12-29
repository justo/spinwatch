package zfs

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func readAtimeCapture(t *testing.T, name string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "zfs", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return string(body)
}

var atimeCaptures = []string{"get-atime-25.10.7.txt", "get-atime-27.0.0-RC.1.txt"}

func TestParseAtime_Captured(t *testing.T) {
	want := map[string]DatasetAtime{
		"pool1": {Dataset: "pool1", Atime: "off", AtimeSource: "local", Relatime: "on", RelatimeSource: "default"},
		"pool1/sw77on": {
			Dataset: "pool1/sw77on", Atime: "on", AtimeSource: "local", Relatime: "on", RelatimeSource: "default",
		},
		"pool1/sw77on/child": {
			Dataset: "pool1/sw77on/child", Atime: "on", AtimeSource: "inherited", AtimeInheritedFrom: "pool1/sw77on",
			Relatime: "on", RelatimeSource: "default",
		},
		"pool1/sw77inh": {
			Dataset: "pool1/sw77inh", Atime: "off", AtimeSource: "inherited", AtimeInheritedFrom: "pool1",
			Relatime: "on", RelatimeSource: "default",
		},
		"pool1/sw77off": {
			Dataset: "pool1/sw77off", Atime: "off", AtimeSource: "local", Relatime: "on", RelatimeSource: "default",
		},
		"pool1/sw77strict": {
			Dataset: "pool1/sw77strict", Atime: "on", AtimeSource: "local", Relatime: "off", RelatimeSource: "local",
		},
		"pool1/sw77rel": {
			Dataset: "pool1/sw77rel", Atime: "on", AtimeSource: "local", Relatime: "on", RelatimeSource: "local",
		},
		"pool1/sw77 space": {
			Dataset: "pool1/sw77 space", Atime: "on", AtimeSource: "local", Relatime: "on", RelatimeSource: "default",
		},
	}
	for _, name := range atimeCaptures {
		t.Run(name, func(t *testing.T) {
			got, err := ParseAtime(readAtimeCapture(t, name))
			if err != nil {
				t.Fatalf("ParseAtime: %v", err)
			}
			byName := map[string]DatasetAtime{}
			for _, d := range got {
				byName[d.Dataset] = d
			}
			for ds, w := range want {
				if !reflect.DeepEqual(byName[ds], w) {
					t.Errorf("%s:\n got %+v\nwant %+v", ds, byName[ds], w)
				}
			}
			if _, ok := byName["pool2"]; !ok {
				t.Error("pool2 missing: every pool passed must be read")
			}
		})
	}
}

func TestParseAtime_RefusesUnknownShapes(t *testing.T) {
	cases := map[string]string{
		"space-separated": "tank atime on local\ntank relatime on default\n",
		"unknown source":  "tank\tatime\ton\tsomewhere\ntank\trelatime\ton\tdefault\n",
		"non on/off":      "tank\tatime\tmaybe\tlocal\ntank\trelatime\ton\tdefault\n",
		"other property":  "tank\tatime\ton\tlocal\ntank\tsync\ton\tdefault\n",
		"relatime absent": "tank\tatime\ton\tlocal\n",
		"repeated":        "tank\tatime\ton\tlocal\ntank\tatime\ton\tlocal\ntank\trelatime\ton\tdefault\n",
		"empty inherited": "tank\tatime\ton\tinherited from \ntank\trelatime\ton\tdefault\n",
	}
	for name, in := range cases {
		if _, err := ParseAtime(in); err == nil {
			t.Errorf("%s: want error", name)
		}
	}
}

func TestParseAtime_NoSourceIsNone(t *testing.T) {
	got, err := ParseAtime("tank\tatime\ton\t-\ntank\trelatime\toff\treceived\n")
	if err != nil {
		t.Fatal(err)
	}
	if got[0].AtimeSource != "none" || got[0].RelatimeSource != "received" {
		t.Errorf("got %+v", got[0])
	}
}

func alwaysAwake(string) bool { return true }

func newTestAtimeCollector(fetch atimeFetchFn) (*AtimeCollector, *time.Time) {
	now := time.Unix(1_800_000_000, 0)
	c := NewAtimeCollector(
		func() map[string]string {
			return map[string]string{"/mnt/tank": "tank", "/mnt/tank/media": "tank/media"}
		},
		func() []string { return []string{"tank"} },
		alwaysAwake,
		nil,
	)
	c.fetch = fetch
	c.now = func() time.Time { return now }
	return c, &now
}

const tankAtime = "tank\tatime\toff\tlocal\ntank\trelatime\ton\tdefault\n" +
	"tank/media\tatime\ton\tlocal\ntank/media\trelatime\toff\tlocal\n" +
	"tank/unmounted\tatime\ton\tlocal\ntank/unmounted\trelatime\ton\tdefault\n"

func TestAtimeCollector_KeepsMountedDatasetsAndCaches(t *testing.T) {
	calls := 0
	c, now := newTestAtimeCollector(func(pools []string) (string, error) {
		calls++
		if !reflect.DeepEqual(pools, []string{"tank"}) {
			t.Errorf("pools = %v", pools)
		}
		return tankAtime, nil
	})
	got, ok := c.Datasets()
	if !ok || len(got) != 2 || got[0].Dataset != "tank" || got[1].Dataset != "tank/media" {
		t.Fatalf("got %+v ok=%v", got, ok)
	}
	*now = now.Add(5 * time.Minute)
	c.Datasets()
	if calls != 1 {
		t.Errorf("calls = %d inside the TTL, want 1", calls)
	}
	*now = now.Add(6 * time.Minute)
	c.Datasets()
	if calls != 2 {
		t.Errorf("calls = %d past the TTL, want 2", calls)
	}
}

func TestAtimeCollector_FailureKeepsLastGoodAndBacksOff(t *testing.T) {
	fail := false
	calls := 0
	c, now := newTestAtimeCollector(func([]string) (string, error) {
		calls++
		if fail {
			return "", errors.New("boom")
		}
		return tankAtime, nil
	})
	if _, ok := c.Datasets(); !ok {
		t.Fatal("first read failed")
	}
	fail = true
	*now = now.Add(11 * time.Minute)
	if got, ok := c.Datasets(); !ok || len(got) != 2 {
		t.Fatalf("a failed refresh must keep the last answer, got %+v ok=%v", got, ok)
	}
	*now = now.Add(time.Minute)
	c.Datasets()
	if calls != 2 {
		t.Errorf("calls = %d inside the retry floor, want 2", calls)
	}
}

func TestAtimeCollector_NeverReadIsNotOK(t *testing.T) {
	c, _ := newTestAtimeCollector(func([]string) (string, error) { return "", errors.New("boom") })
	if _, ok := c.Datasets(); ok {
		t.Error("ok = true with no successful read")
	}
}

func TestAtimeCollector_EmptyMountTableIsNotCached(t *testing.T) {
	c, _ := newTestAtimeCollector(func([]string) (string, error) { return tankAtime, nil })
	mountTable := c.mountTableFn
	c.mountTableFn = func() map[string]string { return nil }
	if got, ok := c.Datasets(); ok {
		t.Fatalf("an empty mount table must not be served as a read, got %+v", got)
	}
	c.mountTableFn = mountTable
	if _, ok := c.Datasets(); !ok {
		t.Error("a pending mount table must not start the retry floor")
	}
}

// twoPools is a collector over tank and pool2 whose power states the test sets,
// counting the reads each pool gets.
type twoPools struct {
	*AtimeCollector
	now     *time.Time
	asleep  map[string]bool
	reads   map[string]int
	failing string
	mounts  map[string]string
	pools   []string
}

func newTwoPools() *twoPools {
	p := &twoPools{
		asleep: map[string]bool{},
		reads:  map[string]int{},
		mounts: map[string]string{"/mnt/tank": "tank", "/mnt/tank/media": "tank/media", "/mnt/pool2": "pool2"},
		pools:  []string{"pool2", "tank"},
	}
	p.AtimeCollector, p.now = newTestAtimeCollector(func(pools []string) (string, error) {
		for _, pool := range pools {
			p.reads[pool]++
			if pool == p.failing {
				return "", errors.New("boom")
			}
		}
		if reflect.DeepEqual(pools, []string{"pool2"}) {
			return "pool2\tatime\toff\tlocal\npool2\trelatime\ton\tdefault\n", nil
		}
		return tankAtime, nil
	})
	p.mountTableFn = func() map[string]string { return p.mounts }
	p.poolNamesFn = func() []string { return p.pools }
	p.awakeFn = func(pool string) bool { return !p.asleep[pool] }
	return p
}

func (p *twoPools) names() []string {
	datasets, _ := p.Datasets()
	names := []string{}
	for _, d := range datasets {
		names = append(names, d.Dataset)
	}
	return names
}

func TestAtimeCollector_SleepingPoolIsNotReadAndOthersStillAre(t *testing.T) {
	p := newTwoPools()
	all := []string{"pool2", "tank", "tank/media"}
	if got := p.names(); !reflect.DeepEqual(got, all) {
		t.Fatalf("first read = %v, want %v", got, all)
	}
	p.asleep["tank"] = true
	for range 12 {
		*p.now = p.now.Add(11 * time.Minute)
		if got := p.names(); !reflect.DeepEqual(got, all) {
			t.Fatalf("got %v, want the sleeping pool's last answer kept: %v", got, all)
		}
	}
	if p.reads["tank"] != 1 || p.reads["pool2"] != 13 {
		t.Errorf("reads = %v, want tank left alone and pool2 read every TTL", p.reads)
	}
	p.asleep["tank"] = false
	p.names()
	if p.reads["tank"] != 2 {
		t.Errorf("tank read %d times, want a refresh on the first request after it wakes", p.reads["tank"])
	}
}

func TestAtimeCollector_FirstReadWaitsForThePoolToWake(t *testing.T) {
	p := newTwoPools()
	p.asleep["tank"], p.asleep["pool2"] = true, true
	if got, ok := p.Datasets(); ok {
		t.Fatalf("got %+v with every pool asleep, want no answer", got)
	}
	p.asleep["pool2"] = false
	if got, ok := p.Datasets(); !ok || len(got) != 1 || got[0].Dataset != "pool2" {
		t.Fatalf("got %+v ok=%v, want pool2 alone while tank is unread", got, ok)
	}
	if p.reads["tank"] != 0 {
		t.Errorf("tank read %d times while asleep, want 0", p.reads["tank"])
	}
	p.asleep["tank"] = false
	if got := p.names(); !reflect.DeepEqual(got, []string{"pool2", "tank", "tank/media"}) {
		t.Errorf("got %v, want tank read as soon as it wakes", got)
	}
}

func TestAtimeCollector_RemovedDatasetAndPoolLeaveWhileAsleep(t *testing.T) {
	p := newTwoPools()
	p.names()
	p.asleep["tank"], p.asleep["pool2"] = true, true
	delete(p.mounts, "/mnt/tank/media")
	if got := p.names(); !reflect.DeepEqual(got, []string{"pool2", "tank"}) {
		t.Errorf("got %v, want tank/media gone with its mount", got)
	}
	p.pools = []string{"pool2"}
	if got := p.names(); !reflect.DeepEqual(got, []string{"pool2"}) {
		t.Errorf("got %v, want an exported pool gone", got)
	}
	p.pools = []string{"pool2", "tank"}
	if got := p.names(); !reflect.DeepEqual(got, []string{"pool2"}) {
		t.Errorf("got %v, want a pool that returns asleep to be unread, not remembered", got)
	}
}

func TestAtimeCollector_OnePoolFailingDoesNotStopTheOther(t *testing.T) {
	p := newTwoPools()
	p.failing = "pool2"
	if got := p.names(); !reflect.DeepEqual(got, []string{"tank", "tank/media"}) {
		t.Errorf("got %v, want tank despite pool2 failing", got)
	}
	*p.now = p.now.Add(time.Minute)
	p.names()
	if p.reads["pool2"] != 1 || p.reads["tank"] != 1 {
		t.Errorf("reads = %v, want pool2 backing off alone", p.reads)
	}
}
