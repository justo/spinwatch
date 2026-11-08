package capture

import (
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

// An event fd's path is rendered in the writer's mount namespace, so a
// container's bind mount arrives as "/data/x" rather than "/mnt/tank/x" (#454).
// hostPaths rebuilds the host path from the writer's own mount entry.
type hostPaths struct {
	readMounts func(pid int) ([]mounttable.Mount, error)
	now        func() time.Time
	byMount    map[uint64]mountRef
}

type mountRef struct {
	mountpoint string
	root       string
	source     string
	seen       time.Time
}

// Mount ids are reused once a mount is gone, so an entry is trusted only this
// long, and only while the raw path still sits under its mountpoint.
const (
	mountRefTTL     = 10 * time.Minute
	mountRefMaxSize = 4096
)

func newHostPaths() *hostPaths {
	return &hostPaths{
		readMounts: func(pid int) ([]mounttable.Mount, error) {
			return mounttable.Read(fmt.Sprintf("/proc/%d/mountinfo", pid))
		},
		now:     time.Now,
		byMount: make(map[uint64]mountRef),
	}
}

// translate returns raw unchanged, with ok false, when the mount cannot be
// placed: the writer gone before its mount was seen, or a source the host has
// not mounted.
func (h *hostPaths) translate(pid int, mntID uint64, raw string, hostMountpoint map[string]string, fsType string) (string, bool) {
	ref, found := h.byMount[mntID]
	if !found || h.now().Sub(ref.seen) > mountRefTTL || !under(raw, ref.mountpoint) {
		ref, found = h.lookup(pid, mntID, fsType)
		if !found || !under(raw, ref.mountpoint) {
			return raw, false
		}
	}
	base, mounted := hostMountpoint[ref.source]
	if !mounted {
		return raw, false
	}
	return path.Join(base, ref.root, strings.TrimPrefix(raw, ref.mountpoint)), true
}

func (h *hostPaths) lookup(pid int, mntID uint64, fsType string) (mountRef, bool) {
	if pid <= 0 {
		return mountRef{}, false
	}
	mounts, err := h.readMounts(pid)
	if err != nil {
		return mountRef{}, false
	}
	for _, m := range mounts {
		if uint64(m.ID) != mntID {
			continue
		}
		if m.FSType != fsType {
			return mountRef{}, false
		}
		if len(h.byMount) >= mountRefMaxSize {
			clear(h.byMount)
		}
		ref := mountRef{mountpoint: m.Mountpoint, root: m.Root, source: m.Source, seen: h.now()}
		h.byMount[mntID] = ref
		return ref, true
	}
	return mountRef{}, false
}

func under(p, mountpoint string) bool {
	return mountpoint == "/" || p == mountpoint || strings.HasPrefix(p, mountpoint+"/")
}

// hostMountpoints inverts mountpoint → dataset. A dataset mounted twice keeps
// its shortest path, the lexically first on a tie, so the choice is stable.
func hostMountpoints(table map[string]string) map[string]string {
	byDataset := make(map[string]string, len(table))
	for mountpoint, dataset := range table {
		current, seen := byDataset[dataset]
		if !seen || len(mountpoint) < len(current) || (len(mountpoint) == len(current) && mountpoint < current) {
			byDataset[dataset] = mountpoint
		}
	}
	return byDataset
}
