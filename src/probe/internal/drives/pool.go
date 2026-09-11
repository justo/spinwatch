package drives

import (
	"bufio"
	"bytes"
	"fmt"
	"log/slog"
	"path/filepath"
	"sort"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// DiscoverPools returns device path → pool name for every ZFS member device on
// the system.
//
// blkid raw-probes every block device (~MBs of real block reads per run), so
// this runs once at probe startup and never again. Pool topology changes while
// the probe is running are unsupported — restart the app after importing,
// exporting or reshaping pools.
//
// A non-nil error means blkid could not be *run*, which is distinct from an
// empty map (it ran and found no ZFS members). Callers must keep those apart:
// they have opposite remediations, and the error may carry
// hostcmd.ErrHostNamespace / ErrHostBinaryNotFound, meaning every other host
// command is failing too.
func DiscoverPools() (map[string]string, error) {
	out, err := hostcmd.Blkid()
	if err != nil {
		return nil, fmt.Errorf("blkid: %w", err)
	}
	if len(out) == 0 {
		return nil, nil
	}
	poolByDevice := parseBlkidOutput(out)
	slog.Debug("discovered ZFS pools", "count", len(poolByDevice))
	return poolByDevice, nil
}

// ResolveAllowlistPools extends pools in place so each allowlist entry is a key
// mapping to the pool it belongs to.
//
// pools is keyed by the kernel names blkid reports (/dev/sda), but a DEVICES
// entry may be one of the kernel's stable symlinks instead — /dev/disk/by-id/…
// is the recommended form, because kernel names shuffle across reboots — and a
// symlink never matches a blkid key. Without this, every drive named that way
// reports an empty pool on GET /drives while looking otherwise healthy.
//
// The alias is added under the entry as configured, so the operator's chosen
// name is what the API keeps reporting. Best effort: an entry that does not
// resolve, or resolves to something blkid never saw, is left as-is.
func ResolveAllowlistPools(pools map[string]string, allowlist []string) {
	if len(pools) == 0 {
		return
	}
	for _, entry := range allowlist {
		if _, known := pools[entry]; known {
			continue
		}
		resolved, err := filepath.EvalSymlinks(entry)
		if err != nil {
			slog.Debug("allowlist device did not resolve — pool association unavailable",
				"device", entry, "err", err)
			continue
		}
		// blkid keys whole disks, but a by-id symlink may point at either the
		// disk or one of its partitions.
		pool, member := pools[resolved]
		if !member {
			pool, member = pools[parentDevice(resolved)]
		}
		if !member {
			slog.Debug("allowlist device is not a known pool member",
				"device", entry, "resolved", resolved)
			continue
		}
		pools[entry] = pool
		slog.Debug("resolved allowlist device to pool", "device", entry, "resolved", resolved, "pool", pool)
	}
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

// parseBlkidOutput reads `blkid -o export`: blank-line-separated stanzas of
// KEY=value lines, one stanza per device.
//
// UNVALIDATED(#277): blkid's export stanzas, and the claim that a TrueNAS ZFS
// member carries TYPE=zfs_member with LABEL=<pool> on the partition, are both
// unread. A miss returns an empty map, not an error — every drive then reports
// no pool while looking healthy.
func parseBlkidOutput(out []byte) map[string]string {
	poolByDevice := make(map[string]string)
	for _, stanza := range bytes.Split(out, []byte("\n\n")) {
		var deviceName, label, fsType string
		scanner := bufio.NewScanner(bytes.NewReader(bytes.TrimSpace(stanza)))
		for scanner.Scan() {
			key, value, ok := strings.Cut(scanner.Text(), "=")
			if !ok {
				continue
			}
			switch key {
			case "DEVNAME":
				deviceName = value
			case "LABEL":
				label = value
			case "TYPE":
				fsType = value
			}
		}
		if fsType == "zfs_member" && label != "" && deviceName != "" {
			poolByDevice[parentDevice(deviceName)] = label
		}
	}
	return poolByDevice
}
