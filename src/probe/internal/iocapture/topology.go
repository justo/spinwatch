package iocapture

import (
	"cmp"
	"fmt"
	"maps"
	"slices"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/ebpf"
	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

type filters struct {
	pools    []string
	datasets []ebpf.Dataset
}

func (f filters) equal(other filters) bool {
	return slices.Equal(f.pools, other.pools) && slices.Equal(f.datasets, other.datasets)
}

func (f filters) without(excluded map[string]bool) filters {
	var result filters
	for _, pool := range f.pools {
		if !excluded[pool] {
			result.pools = append(result.pools, pool)
		}
	}
	for _, dataset := range f.datasets {
		if !excluded[dataset.Pool()] {
			result.datasets = append(result.datasets, dataset)
		}
	}
	return result
}

// A new dataset can miss ZPL calls until the filter refreshes. An unmount
// alone loses nothing unless another ZFS mount reuses the device number.
func (f filters) lossesUntil(next filters, devs map[ebpf.Dev]bool) []Gap {
	lost := make(map[string]bool) // pool to whether it lost every stream
	before, after := setOf(f.datasets), setOf(next.datasets)
	for dataset := range after {
		if !before[dataset] {
			lost[dataset.Pool()] = false
		}
	}
	for dataset := range before {
		if !after[dataset] && devs[dataset.Dev] {
			lost[dataset.Pool()] = false
		}
	}
	poolsBefore, poolsAfter := setOf(f.pools), setOf(next.pools)
	for _, pool := range slices.Concat(f.pools, next.pools) {
		if poolsBefore[pool] != poolsAfter[pool] {
			lost[pool] = true
		}
	}
	var gaps []Gap
	for pool, everything := range lost {
		if everything {
			gaps = append(gaps, Gap{Pool: pool})
			continue
		}
		gaps = append(gaps, Gap{Pool: pool, Stream: ebpf.StreamActivity}, Gap{Pool: pool, Stream: ebpf.StreamTxgWriters})
	}
	return gaps
}

func setOf[T comparable](items []T) map[T]bool {
	set := make(map[T]bool, len(items))
	for _, item := range items {
		set[item] = true
	}
	return set
}

func unionOf(a, b map[string]bool) map[string]bool {
	union := make(map[string]bool, len(a)+len(b))
	maps.Copy(union, a)
	maps.Copy(union, b)
	return union
}

type Rotation uint8

const (
	UnknownRotation Rotation = iota
	SolidState
	Rotational
)

// watchedMounts also returns the pools it cannot classify, including any TrueNAS does not report.
func watchedMounts(mounts []mounttable.Mount, rotation map[string]Rotation, excluded map[string]bool) (filters, map[ebpf.Dev]bool, map[string]bool, error) {
	devs := make(map[ebpf.Dev]bool)
	watched := make(map[ebpf.Dataset]bool)
	var result filters
	unknown := make(map[string]bool)
	for pool, kind := range rotation {
		if excluded[pool] {
			continue
		}
		if kind == Rotational {
			result.pools = append(result.pools, pool)
		}
		if kind == UnknownRotation {
			unknown[pool] = true
		}
	}
	slices.Sort(result.pools)
	for _, mount := range mounts {
		if mount.FSType != "zfs" {
			continue
		}
		dev, err := ebpf.ParseDev(mount.Device)
		if err != nil {
			return filters{}, nil, nil, fmt.Errorf("host ZFS mount device: %w", err)
		}
		devs[dev] = true
		dataset := ebpf.Dataset{Dev: dev, Name: mount.Source}
		pool := dataset.Pool()
		if excluded[pool] || strings.Contains(mount.Source, "@") {
			continue
		}
		kind := rotation[pool]
		switch kind {
		case UnknownRotation:
			unknown[pool] = true
		case Rotational:
			watched[dataset] = true
		}
	}
	for dataset := range watched {
		result.datasets = append(result.datasets, dataset)
	}
	slices.SortFunc(result.datasets, func(a, b ebpf.Dataset) int {
		return cmp.Or(cmp.Compare(a.Name, b.Name), cmp.Compare(a.Dev.Major, b.Dev.Major), cmp.Compare(a.Dev.Minor, b.Dev.Minor))
	})
	return result, devs, unknown, nil
}
