package drives

import (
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
