package drives

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"log/slog"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// zfsMountOutput is the top-level structure returned by `zfs mount -j`.
type zfsMountOutput struct {
	OutputVersion zfsMountVersion       `json:"output_version"`
	Datasets      map[string]zfsDataset `json:"datasets"`
}

type zfsMountVersion struct {
	Command      string `json:"command"`
	VersionMajor int    `json:"vers_major"`
	VersionMinor int    `json:"vers_minor"`
}

type zfsDataset struct {
	Mountpoint string `json:"mountpoint"`
	Filesystem string `json:"filesystem"`
}

// DiscoverPools runs blkid and returns a map of device path → pool name
// for all ZFS member devices found on the system.
//
// blkid raw-probes every block device (~MBs of real block reads per run), so
// discovery is intentionally run once at probe startup and never again. Pool
// topology changes while the probe is running are unsupported — restart the
// app after importing, exporting, or reshaping pools.
//
// A non-nil error means blkid could not be run at all — distinct from an empty
// map, which means it ran and found no ZFS members. The caller must keep those
// apart: they have opposite remediations, and the error may carry
// hostcmd.ErrHostNamespace / hostcmd.ErrHostBinaryNotFound, in which case every
// other host command is failing too.
func DiscoverPools() (map[string]string, error) {
	out, err := hostcmd.Blkid()
	if err != nil {
		return nil, fmt.Errorf("blkid: %w", err)
	}
	if len(out) == 0 {
		return nil, nil
	}
	result := parseBlkidOutput(out)
	slog.Debug("discovered ZFS pools", "count", len(result))
	return result, nil
}

// ResolveAllowlistPools extends pools in place so that each allowlist entry is
// a key mapping to the pool it belongs to.
//
// pools is keyed by the kernel names blkid reports (/dev/sda). A DEVICES entry
// may instead be one of the kernel's stable symlinks — /dev/disk/by-id/… is
// the form the docs recommend, because kernel names shuffle across reboots —
// and a symlink never matches a blkid key. Without this, every drive named that
// way reports an empty pool on GET /drives while looking otherwise healthy.
//
// The alias is added under the entry as configured, so the operator's chosen
// name is what the API keeps reporting. Best effort: an entry that doesn't
// resolve, or resolves to something blkid never saw, is left as-is.
func ResolveAllowlistPools(pools map[string]string, allowlist []string) {
	if len(pools) == 0 {
		return
	}
	for _, entry := range allowlist {
		if _, ok := pools[entry]; ok {
			continue
		}
		node, err := filepath.EvalSymlinks(entry)
		if err != nil {
			slog.Debug("allowlist device did not resolve — pool association unavailable",
				"device", entry, "err", err)
			continue
		}
		// blkid keys whole disks (parentDevice is applied to its output), but a
		// by-id symlink may point at either the disk or one of its partitions.
		pool, ok := pools[node]
		if !ok {
			pool, ok = pools[parentDevice(node)]
		}
		if !ok {
			slog.Debug("allowlist device is not a known pool member",
				"device", entry, "resolved", node)
			continue
		}
		pools[entry] = pool
		slog.Debug("resolved allowlist device to pool", "device", entry, "resolved", node, "pool", pool)
	}
}

// DiscoverDatasets returns the live `mountpoint → dataset` table for the
// given pools (a DiscoverPools result), using `zfs mount -j`. Unlike
// `zfs list`, this reflects live mount state — datasets configured with a
// mountpoint but not currently mounted (e.g. after pool migration where two
// datasets share a mountpoint) are correctly excluded.
//
// This is the single discovery source for event capture: the watch paths are
// its keys, and the table itself is exposed on GET /health so the web service
// can map an event path back to its ZFS dataset (longest-prefix match).
// Like DiscoverPools, it is called once at probe startup.
func DiscoverDatasets(pools map[string]string) map[string]string {
	if len(pools) == 0 {
		slog.Warn("no ZFS member devices found — watch paths will be empty")
		return nil
	}
	poolSet := make(map[string]bool)
	for _, pool := range pools {
		poolSet[pool] = true
	}

	out, err := hostcmd.ZfsMount()
	if err != nil {
		slog.Warn("zfs mount failed — watch path discovery unavailable", "err", err)
		return nil
	}
	if len(out) == 0 {
		return nil
	}

	var result zfsMountOutput
	if err := json.Unmarshal(out, &result); err != nil {
		slog.Warn("zfs mount output unparseable", "err", err)
		return nil
	}

	table := datasetsFromMount(result, poolSet)
	slog.Debug("discovered datasets", "count", len(table))
	return table
}

// PoolNames returns the distinct pool names in a DiscoverPools result, sorted.
func PoolNames(pools map[string]string) []string {
	seen := make(map[string]bool, len(pools))
	names := make([]string, 0, len(pools))
	for _, pool := range pools {
		if !seen[pool] {
			seen[pool] = true
			names = append(names, pool)
		}
	}
	sort.Strings(names)
	return names
}

// watchPathsFromMount filters a zfsMountOutput to mountpoints belonging to
// the given pool set. Extracted for testing without exec.
func watchPathsFromMount(result zfsMountOutput, pools map[string]bool) []string {
	var paths []string
	for dataset, info := range result.Datasets {
		pool, _, _ := strings.Cut(dataset, "/")
		if pools[pool] && info.Mountpoint != "" {
			paths = append(paths, info.Mountpoint)
		}
	}
	return paths
}

// datasetsFromMount filters a zfsMountOutput to mountpoint→dataset entries
// belonging to the given pool set. Extracted for testing without exec.
func datasetsFromMount(result zfsMountOutput, pools map[string]bool) map[string]string {
	table := make(map[string]string)
	for dataset, info := range result.Datasets {
		pool, _, _ := strings.Cut(dataset, "/")
		if pools[pool] && info.Mountpoint != "" {
			table[info.Mountpoint] = dataset
		}
	}
	return table
}

func parseBlkidOutput(out []byte) map[string]string {
	result := make(map[string]string)
	stanzas := bytes.Split(out, []byte("\n\n"))
	for _, stanza := range stanzas {
		var devname, label, fstype string
		scanner := bufio.NewScanner(bytes.NewReader(bytes.TrimSpace(stanza)))
		for scanner.Scan() {
			key, val, ok := strings.Cut(scanner.Text(), "=")
			if !ok {
				continue
			}
			switch key {
			case "DEVNAME":
				devname = val
			case "LABEL":
				label = val
			case "TYPE":
				fstype = val
			}
		}
		if fstype == "zfs_member" && label != "" && devname != "" {
			result[parentDevice(devname)] = label
		}
	}
	return result
}

// nvmeNamespace matches an NVMe namespace with an optional partition suffix.
// The namespace itself ends in digits, so it cannot be told from a partition by
// shape alone — see parentDevice.
var nvmeNamespace = regexp.MustCompile(`^(.*nvme\d+n\d+)(?:p\d+)?$`)

// parentDevice maps a partition path to its whole disk: /dev/sda1 → /dev/sda,
// /dev/nvme0n1p2 → /dev/nvme0n1. A path that is already a whole disk is
// returned unchanged.
//
// NVMe is handled explicitly because a namespace ends in digits without being a
// partition: /dev/nvme0n1 IS the disk, and stripping its trailing digits yields
// /dev/nvme0n, which does not exist. That mattered little while this only saw
// blkid output for rotational members, but the same mapping now joins zpool
// vdevs to drives (#209), so the two callers must agree.
//
// Kept in step with parentDevice in src/core/server/src/poller/vdevState.ts.
func parentDevice(dev string) string {
	if m := nvmeNamespace.FindStringSubmatch(dev); m != nil {
		return m[1]
	}
	i := len(dev) - 1
	for i >= 0 && dev[i] >= '0' && dev[i] <= '9' {
		i--
	}
	if i >= len(dev)-1 {
		return dev
	}
	// mmcblk0p1, md0p1, loop0p1: a `p` after a digit separates the partition
	// number. Without this they strip to /dev/mmcblk0p, which exists nowhere.
	if dev[i] == 'p' && i > 0 && dev[i-1] >= '0' && dev[i-1] <= '9' {
		return dev[:i]
	}
	return dev[:i+1]
}
