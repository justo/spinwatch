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
// the system, plus the stable /dev/disk/by-partuuid/… paths ZFS may name those
// members by.
//
// The alias map exists because `zpool status -L` resolves a vdev's symlink only
// while the device is still there: once a drive is pulled, the link goes with
// it and zpool falls back to printing the partition UUID it was opened with —
// exactly when naming the failed drive matters (#287). blkid saw that pairing
// while the drive was present, so it is the one record of it that outlives the
// drive.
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
func DiscoverPools() (pools map[string]string, aliases map[string]string, err error) {
	out, err := hostcmd.Blkid()
	if err != nil {
		return nil, nil, fmt.Errorf("blkid: %w", err)
	}
	if len(out) == 0 {
		return nil, nil, nil
	}
	poolByDevice, deviceByAlias := parseBlkidOutput(out)
	slog.Debug("discovered ZFS pools", "count", len(poolByDevice), "aliases", len(deviceByAlias))
	return poolByDevice, deviceByAlias, nil
}

// ResolveMemberPath maps a path `zpool status` used to name a member onto a
// real device node: through the filesystem while the device is present, and
// through the startup blkid pairing once it is not. The live link wins, being
// current where the pairing is as old as the probe. A path neither can place —
// the bare GUID zpool prints for a fully removed device — is returned as-is,
// since naming a drive we cannot locate would be worse than naming none.
func ResolveMemberPath(path string, aliases map[string]string) string {
	if resolved, err := filepath.EvalSymlinks(path); err == nil {
		return resolved
	}
	if device, known := aliases[path]; known {
		return device
	}
	return path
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
// PARTUUID is read per *partition*, before the partition is folded into its
// whole disk, since that is the granularity ZFS names members at. UUID is
// deliberately not aliased: on a zfs_member it is the pool GUID, shared by
// every member, so it would point several drives at one device.
//
// UNVALIDATED(#277): the claim that a TrueNAS ZFS member carries
// TYPE=zfs_member with LABEL=<pool> on the partition is unread. A miss returns
// empty maps, not an error — every drive then reports no pool while looking
// healthy.
func parseBlkidOutput(out []byte) (poolByDevice, deviceByAlias map[string]string) {
	poolByDevice = make(map[string]string)
	deviceByAlias = make(map[string]string)
	for _, stanza := range bytes.Split(out, []byte("\n\n")) {
		var deviceName, label, fsType, partUUID string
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
			case "PARTUUID":
				partUUID = value
			}
		}
		if fsType != "zfs_member" || label == "" || deviceName == "" {
			continue
		}
		disk := parentDevice(deviceName)
		poolByDevice[disk] = label
		if partUUID != "" {
			deviceByAlias["/dev/disk/by-partuuid/"+partUUID] = disk
		}
	}
	return poolByDevice, deviceByAlias
}
