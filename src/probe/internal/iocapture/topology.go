package iocapture

import (
	"cmp"
	"fmt"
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

type Rotation uint8

const (
	UnknownRotation Rotation = iota
	SolidState
	Rotational
)

func watchedMounts(mounts []mounttable.Mount, rotation map[string]Rotation, excluded map[string]bool) (filters, map[ebpf.Dev]bool, bool, error) {
	devs := make(map[ebpf.Dev]bool)
	watched := make(map[ebpf.Dataset]bool)
	var result filters
	uncertain := false
	for pool, kind := range rotation {
		if excluded[pool] {
			continue
		}
		if kind == Rotational {
			result.pools = append(result.pools, pool)
		}
		uncertain = uncertain || kind == UnknownRotation
	}
	slices.Sort(result.pools)
	for _, mount := range mounts {
		if mount.FSType != "zfs" {
			continue
		}
		dev, err := ebpf.ParseDev(mount.Device)
		if err != nil {
			return filters{}, nil, false, fmt.Errorf("host ZFS mount device: %w", err)
		}
		devs[dev] = true
		dataset := ebpf.Dataset{Dev: dev, Name: mount.Source}
		pool := dataset.Pool()
		if excluded[pool] || strings.Contains(mount.Source, "@") {
			continue
		}
		kind := rotation[pool]
		uncertain = uncertain || kind == UnknownRotation
		if kind == Rotational {
			watched[dataset] = true
		}
	}
	for dataset := range watched {
		result.datasets = append(result.datasets, dataset)
	}
	slices.SortFunc(result.datasets, func(a, b ebpf.Dataset) int {
		return cmp.Or(cmp.Compare(a.Name, b.Name), cmp.Compare(a.Dev.Major, b.Dev.Major), cmp.Compare(a.Dev.Minor, b.Dev.Minor))
	})
	return result, devs, uncertain, nil
}
