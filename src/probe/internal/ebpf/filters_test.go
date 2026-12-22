package ebpf

import (
	"errors"
	"maps"
	"slices"
	"strings"
	"testing"
)

// fakeFilter records the kernel filter map's contents and can refuse keys.
type fakeFilter[K comparable] struct {
	entries map[K]uint32
	ops     []string
	refuse  map[K]bool
}

func newFakeFilter[K comparable]() *fakeFilter[K] {
	return &fakeFilter[K]{entries: map[K]uint32{}, refuse: map[K]bool{}}
}

func (f *fakeFilter[K]) Put(k K, id uint32) error {
	if f.refuse[k] {
		return errors.New("refused")
	}
	f.ops = append(f.ops, "put")
	f.entries[k] = id
	return nil
}

func (f *fakeFilter[K]) Delete(k K) error {
	if f.refuse[k] {
		return errors.New("refused")
	}
	f.ops = append(f.ops, "delete")
	delete(f.entries, k)
	return nil
}

func devKey(d Dataset) uint32 { return d.Dev.kernel() }

func TestSyncFilterWritesOnlyChanges(t *testing.T) {
	b, f := newBindings[Dataset](), newFakeFilter[uint32]()
	a := Dataset{Dev{0, 50}, "tank/a"}
	c := Dataset{Dev{0, 51}, "tank/c"}
	if err := syncFilter(b, []Dataset{a, c}, devKey, f); err != nil {
		t.Fatal(err)
	}
	if len(f.ops) != 2 || len(f.entries) != 2 {
		t.Fatalf("first sync: ops %v entries %v", f.ops, f.entries)
	}
	f.ops = nil
	if err := syncFilter(b, []Dataset{c, a, a}, devKey, f); err != nil {
		t.Fatal(err)
	}
	if len(f.ops) != 0 {
		t.Errorf("unchanged set wrote %v", f.ops)
	}
}

func TestIDsAreNeverReused(t *testing.T) {
	b, f := newBindings[Dataset](), newFakeFilter[uint32]()
	a := Dataset{Dev{0, 50}, "tank/a"}
	syncFilter(b, []Dataset{a}, devKey, f)
	first := f.entries[50]

	syncFilter(b, nil, devKey, f)
	if len(f.entries) != 0 {
		t.Fatalf("unwatch left %v", f.entries)
	}
	syncFilter(b, []Dataset{a}, devKey, f)
	if again := f.entries[50]; again == first {
		t.Errorf("re-watched dataset got its old id %d back", first)
	}
	if got, ok := b.lookup(first); !ok || got != a {
		t.Errorf("retired id %d no longer names %v (rows still in buffers need it)", first, a)
	}
}

func TestReusedDeviceGetsANewIDAndDeletesFirst(t *testing.T) {
	b, f := newBindings[Dataset](), newFakeFilter[uint32]()
	old := Dataset{Dev{0, 50}, "tank/old"}
	syncFilter(b, []Dataset{old}, devKey, f)
	oldID := f.entries[50]
	f.ops = nil

	replacement := Dataset{Dev{0, 50}, "tank/new"} // the kernel handed the anon dev to another mount
	if err := syncFilter(b, []Dataset{replacement}, devKey, f); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(f.ops, []string{"delete", "put"}) {
		t.Errorf("ops %v, want the old binding removed before the new one is written", f.ops)
	}
	newID := f.entries[50]
	if newID == oldID {
		t.Fatal("a different dataset on the same device kept the old id")
	}
	if got, _ := b.lookup(newID); got != replacement {
		t.Errorf("new id names %v", got)
	}
	if got, _ := b.lookup(oldID); got != old {
		t.Errorf("old id now names %v; rows counted before the change would be relabelled", got)
	}
}

func TestSyncFilterKeepsWhatSucceeded(t *testing.T) {
	b, f := newBindings[string](), newFakeFilter[[poolNameLen]byte]()
	f.refuse[mustPoolKey("pool2")] = true
	err := syncFilter(b, []string{"tank", "pool2"}, mustPoolKey, f)
	if err == nil || !strings.Contains(err.Error(), "pool2") {
		t.Fatalf("err = %v, want it to name pool2", err)
	}
	if _, ok := f.entries[mustPoolKey("tank")]; !ok {
		t.Error("tank was not watched although its put succeeded")
	}
	delete(f.refuse, mustPoolKey("pool2"))
	if err := syncFilter(b, []string{"tank", "pool2"}, mustPoolKey, f); err != nil {
		t.Fatal(err)
	}
	if got := slices.Sorted(maps.Values(f.entries)); len(got) != 2 || got[0] == got[1] {
		t.Errorf("ids %v", got)
	}
}

func TestPoolKeyLimits(t *testing.T) {
	ok := strings.Repeat("p", poolNameLen-2)
	key, err := poolKey(ok)
	if err != nil {
		t.Fatalf("62-byte name refused: %v", err)
	}
	if key[poolNameLen-2] != 0 || key[poolNameLen-1] != 0 {
		t.Error("key not NUL-padded")
	}
	// The kernel cannot tell a 63-byte name from a longer one cut to 63, so neither may be watched.
	for _, bad := range []string{"", strings.Repeat("p", poolNameLen-1), strings.Repeat("p", 300)} {
		if _, err := poolKey(bad); !errors.Is(err, ErrPoolNameTooLong) {
			t.Errorf("poolKey(%d bytes) = %v", len(bad), err)
		}
	}
}

func TestCheckDatasetsRefusesTwoDatasetsOnOneDevice(t *testing.T) {
	if err := checkDatasets([]Dataset{{Dev{0, 5}, "tank/a"}, {Dev{0, 5}, "tank/b"}}); err == nil {
		t.Error("accepted two datasets on 0:5")
	}
	if err := checkDatasets([]Dataset{{Dev{0, 5}, "tank/a"}, {Dev{0, 5}, "tank/a"}, {Dev{0, 6}, "tank/b"}}); err != nil {
		t.Error(err)
	}
}

// A failed removal must not let the replacement's put go through: the retry's removal of the
// old binding would then delete the replacement's kernel entry while Go still counts it watched.
func TestAFailedRemovalHoldsBackTheReplacementOnItsKey(t *testing.T) {
	b, f := newBindings[Dataset](), newFakeFilter[uint32]()
	old := Dataset{Dev{0, 50}, "tank/old"}
	syncFilter(b, []Dataset{old}, devKey, f)
	oldID := f.entries[50]

	replacement := Dataset{Dev{0, 50}, "tank/new"}
	f.refuse[50] = true
	if err := syncFilter(b, []Dataset{replacement}, devKey, f); err == nil {
		t.Fatal("a failed removal was not reported")
	}
	if f.entries[50] != oldID {
		t.Fatalf("kernel entry %d, want the old binding %d kept until it can be removed", f.entries[50], oldID)
	}
	delete(f.refuse, 50)
	if err := syncFilter(b, []Dataset{replacement}, devKey, f); err != nil {
		t.Fatal(err)
	}
	newID, ok := f.entries[50]
	if !ok || newID == oldID {
		t.Fatalf("after the retry the kernel has %v (ok %v), want the replacement's new id", newID, ok)
	}
	if got, _ := b.lookup(newID); got != replacement {
		t.Errorf("new id names %v", got)
	}
	if got, _ := b.lookup(oldID); got != old {
		t.Errorf("old id names %v; rows counted before the change would be relabelled", got)
	}
}
