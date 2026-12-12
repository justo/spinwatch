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
