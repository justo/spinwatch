package capture

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/events"
)

func TestPoolAccess(t *testing.T) {
	host := map[string]string{
		"/mnt/pool1":        "pool1",
		"/mnt/pool1/foobar": "pool1/foobar",
		"/mnt/.ix-apps":     "pool1/ix-apps",
		"/mnt/pool2":        "pool2",
		"/mnt/pool2/new":    "pool2/new",
		"/mnt/pool3":        "pool3",
		"/":                 "boot-pool/ROOT/25.10.7",
		"/var/db/system":    "boot-pool/.system",
		"/mnt/pool4/mydata": "pool4/mydata",
		"/mnt/pool4/other":  "pool4/other",
	}
	own := map[string]string{
		"/mnt/pool1":        "pool1",
		"/mnt/pool1/foobar": "pool1/foobar",
		"/mnt/pool2":        "pool2",
		// An unrelated filesystem at a host mountpoint is not that dataset.
		"/mnt/pool3":        "pool9",
		"/mnt/pool4/mydata": "pool4/mydata",
	}
	got := map[string]PoolAccess{}
	for _, a := range poolAccess(host, own) {
		got[a.Pool] = a
	}

	want := map[string]struct {
		status    string
		unwatched []DatasetAccess
	}{
		"pool1":     {AccessWatched, []DatasetAccess{{"pool1/ix-apps", "/mnt/.ix-apps", false}}},
		"pool2":     {AccessPartial, []DatasetAccess{{"pool2/new", "/mnt/pool2/new", true}}},
		"pool3":     {AccessNotAdded, []DatasetAccess{{"pool3", "/mnt/pool3", true}}},
		"pool4":     {AccessPartial, []DatasetAccess{{"pool4/other", "/mnt/pool4/other", true}}},
		"boot-pool": {AccessUnavailable, []DatasetAccess{{"boot-pool/ROOT/25.10.7", "/", false}, {"boot-pool/.system", "/var/db/system", false}}},
	}
	if len(got) != len(want) {
		t.Fatalf("got pools %v, want %d", got, len(want))
	}
	for pool, w := range want {
		if got[pool].Status != w.status {
			t.Errorf("%s: status %q, want %q", pool, got[pool].Status, w.status)
		}
		if !reflect.DeepEqual(got[pool].Unwatched, w.unwatched) {
			t.Errorf("%s: unwatched %+v, want %+v", pool, got[pool].Unwatched, w.unwatched)
		}
	}
}

func TestSetOwnMountsWatchesOnlyReachableDatasets(t *testing.T) {
	table := map[string]string{"/mnt/pool1": "pool1", "/mnt/pool1/new": "pool1/new", "/mnt/pool2": "pool2"}
	r := NewRunner(events.NewBuffer(10), table, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if r.Access() != nil {
		t.Errorf("Access() = %v before SetOwnMounts, want nil", r.Access())
	}

	pending := NewRunner(events.NewBuffer(10), nil, nil, nil, slog.New(slog.NewTextHandler(io.Discard, nil)))
	pending.SetOwnMounts(func() (map[string]string, error) { return map[string]string{}, nil })
	if got := pending.Access(); got != nil {
		t.Errorf("Access() = %v before the first discovery, want nil (pending, not empty)", got)
	}

	r.SetOwnMounts(func() (map[string]string, error) { return map[string]string{"/mnt/pool1": "pool1"}, nil })

	if got := r.WatchPaths(); !reflect.DeepEqual(got, []string{"/mnt/pool1"}) {
		t.Errorf("WatchPaths() = %v, want [/mnt/pool1]", got)
	}
	if got := r.MountTable(); len(got) != 3 {
		t.Errorf("MountTable() = %v, want the host's full table", got)
	}
	if got := r.Access(); len(got) != 2 || got[0].Status != AccessPartial || got[1].Status != AccessNotAdded {
		t.Errorf("Access() = %+v, want pool1 partial, pool2 not_added", got)
	}
}

func TestReadOwnMounts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mountinfo")
	info := "" +
		"36 25 0:32 / /mnt/pool1 ro,relatime shared:1 - zfs pool1 rw,xattr,posixacl\n" +
		"37 36 0:33 / /mnt/pool1/my\\040files ro,relatime shared:2 - zfs pool1/my\\040files rw,xattr\n" +
		"38 25 0:34 / /dev rw,nosuid - devtmpfs udev rw\n" +
		"garbage\n"
	if err := os.WriteFile(path, []byte(info), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := readOwnMounts(path, "zfs")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"/mnt/pool1": "pool1", "/mnt/pool1/my files": "pool1/my files"}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("readOwnMounts = %v, want %v", got, want)
	}
}

// The Custom App compose binds all of /mnt, which brings every dataset mounted
// at start — the apps dataset included, which the catalog could never grant.
func TestPoolAccessWithAllOfMntMounted(t *testing.T) {
	host := map[string]string{
		"/mnt/pool1":        "pool1",
		"/mnt/pool1/foobar": "pool1/foobar",
		"/mnt/.ix-apps":     "pool1/ix-apps",
		"/mnt/pool2":        "pool2",
		"/":                 "boot-pool/ROOT/25.10.7",
		"/mnt":              "boot-pool/ROOT/25.10.7/mnt",
	}
	// Found on the rig: the bound /mnt is itself a boot-pool dataset.
	own := map[string]string{
		"/mnt":              "boot-pool/ROOT/25.10.7/mnt",
		"/mnt/pool1":        "pool1",
		"/mnt/pool1/foobar": "pool1/foobar",
		"/mnt/.ix-apps":     "pool1/ix-apps",
		"/mnt/pool2":        "pool2",
	}
	for _, a := range poolAccess(host, own) {
		want := AccessWatched
		if a.Pool == "boot-pool" {
			want = AccessUnavailable
		}
		if a.Status != want || (a.Pool != "boot-pool" && len(a.Unwatched) != 0) {
			t.Errorf("%s: %+v, want %s with nothing unwatched", a.Pool, a, want)
		}
	}
}
