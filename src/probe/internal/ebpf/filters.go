package ebpf

import (
	"errors"
	"fmt"
	"slices"
)

// poolNameLen is POOL_NAME_LEN in the C source; the kernel drops names that fill it.
const poolNameLen = 64

// maxPoolName is the longest name the kernel can match: 63 bytes plus NUL fill the buffer, which it treats as cut.
const maxPoolName = poolNameLen - 2

var ErrPoolNameTooLong = fmt.Errorf("pool name empty or longer than %d bytes cannot be watched", maxPoolName)

// bindings gives each watched item an id that is never reused, so a drained row names
// what was watched when it was counted, even if the watch set changed since.
type bindings[T comparable] struct {
	active map[T]uint32
	byID   map[uint32]T
	nextID uint32
}

func newBindings[T comparable]() *bindings[T] {
	return &bindings[T]{active: map[T]uint32{}, byID: map[uint32]T{}, nextID: 1} // 0 means "not watched" in the kernel
}

// plan returns the entries to add (with fresh ids) and the ids to retire for the desired set.
// An item removed and added again gets a new id: rows counted before are not relabelled.
func (b *bindings[T]) plan(desired []T) (add map[T]uint32, remove map[T]uint32) {
	want := make(map[T]bool, len(desired))
	for _, item := range desired {
		want[item] = true
	}
	add, remove = map[T]uint32{}, map[T]uint32{}
	next := b.nextID
	for item := range want {
		if _, ok := b.active[item]; !ok {
			add[item] = next
			next++
		}
	}
	for item, id := range b.active {
		if !want[item] {
			remove[item] = id
		}
	}
	return add, remove
}

func (b *bindings[T]) commitAdd(item T, id uint32) {
	b.active[item] = id
	b.byID[id] = item
	if id >= b.nextID {
		b.nextID = id + 1
	}
}

func (b *bindings[T]) commitRemove(item T) { delete(b.active, item) }

// lookup names an id, including retired ones still present in undrained rows.
func (b *bindings[T]) lookup(id uint32) (T, bool) {
	item, ok := b.byID[id]
	return item, ok
}

// filterWriter is the kernel filter map as the sync sees it.
type filterWriter[K any] interface {
	Put(key K, id uint32) error
	Delete(key K) error
}

// syncFilter brings a kernel filter map to the desired set, removals first. Each committed change
// is kept when a later one fails; an addition on a key whose removal failed waits for a retry.
func syncFilter[T, K comparable](b *bindings[T], desired []T, key func(T) K, w filterWriter[K]) error {
	add, remove := b.plan(desired)
	var errs []error
	stuck := map[K]bool{}
	for _, item := range sortedByID(remove) {
		if err := w.Delete(key(item)); err != nil {
			errs = append(errs, fmt.Errorf("unwatch %v: %w", item, err))
			stuck[key(item)] = true
			continue
		}
		b.commitRemove(item)
	}
	for _, item := range sortedByID(add) {
		if stuck[key(item)] {
			// Writing it now would let the retry's removal of the old binding delete it.
			errs = append(errs, fmt.Errorf("watch %v: waits until its key's old binding is removed", item))
			continue
		}
		if err := w.Put(key(item), add[item]); err != nil {
			errs = append(errs, fmt.Errorf("watch %v: %w", item, err))
			continue
		}
		b.commitAdd(item, add[item])
	}
	return errors.Join(errs...)
}

func sortedByID[T comparable](m map[T]uint32) []T {
	items := make([]T, 0, len(m))
	for item := range m {
		items = append(items, item)
	}
	slices.SortFunc(items, func(a, b T) int { return int(m[a]) - int(m[b]) })
	return items
}

// poolKey is the watched_pools key: the name NUL-padded to 64 bytes.
func poolKey(name string) ([poolNameLen]byte, error) {
	var key [poolNameLen]byte
	if name == "" || len(name) > maxPoolName {
		return key, fmt.Errorf("%q: %w", name, ErrPoolNameTooLong)
	}
	copy(key[:], name)
	return key, nil
}

func mustPoolKey(name string) [poolNameLen]byte {
	key, _ := poolKey(name) // validated by the caller
	return key
}

// checkDatasets rejects two watched datasets on one s_dev: the kernel can key only one of them.
func checkDatasets(ds []Dataset) error {
	seen := map[Dev]string{}
	for _, d := range ds {
		if other, ok := seen[d.Dev]; ok && other != d.Name {
			return fmt.Errorf("datasets %q and %q share device %s", other, d.Name, d.Dev)
		}
		seen[d.Dev] = d.Name
	}
	return nil
}
