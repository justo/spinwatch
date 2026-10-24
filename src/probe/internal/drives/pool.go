package drives

import (
	"log/slog"
	"path/filepath"
	"sort"
)

// ResolveMemberPath maps a path `zpool status` used to name a member onto a
// real device node: through the filesystem while the device is present, and
// through the partuuid aliases discovery remembered once it is not (#287). The
// live link wins, being current where the aliases may be old. A path neither
// can place — the bare GUID zpool prints for a fully removed device — is
// returned as-is, since naming a drive we cannot locate would be worse than
// naming none.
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
// pools is keyed by kernel names (/dev/sda), but a DEVICES entry may be one of
// the kernel's stable symlinks instead — /dev/disk/by-id/… is the recommended
// form, because kernel names shuffle across reboots — and a symlink never
// matches a kernel-name key. Without this, every drive named that way reports
// an empty pool on GET /drives while looking otherwise healthy.
//
// The alias is added under the entry as configured, so the operator's chosen
// name is what the API keeps reporting. Best effort: an entry that does not
// resolve, or resolves to something discovery never saw, is left as-is.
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
		// pools keys whole disks, but a by-id symlink may point at either the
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

// PoolNames returns the distinct pool names in a device → pool map, sorted.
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
