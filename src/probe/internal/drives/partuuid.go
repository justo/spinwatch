package drives

import (
	"os"
	"path/filepath"
)

// partUUIDDir is the path zpool names a member by, and so the prefix every key
// here carries regardless of where the snapshot was read from.
const partUUIDDir = "/dev/disk/by-partuuid"

func partUUIDRoot() string {
	if root := os.Getenv("SPINWATCH_DEV_DISK"); root != "" {
		return filepath.Join(root, "by-partuuid")
	}
	return partUUIDDir
}

// AliasesByPartUUID snapshots partition UUID → whole disk from udev's symlink
// directory, which is what blkid's alias map used to provide (#287, #231).
//
// A readdir over symlinks, so unlike blkid it touches no device and can be
// re-taken on every discovery pass. It still has to be a snapshot: the link
// disappears with the drive, and a departed member is exactly when zpool falls
// back to naming one by UUID.
func AliasesByPartUUID() (map[string]string, error) {
	entries, err := os.ReadDir(partUUIDRoot())
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]string{}, nil
		}
		return nil, err
	}
	aliases := make(map[string]string, len(entries))
	for _, entry := range entries {
		resolved, err := filepath.EvalSymlinks(filepath.Join(partUUIDRoot(), entry.Name()))
		if err != nil {
			continue
		}
		// Normalised to /dev/<name>, the form PoolsByDevice keys by: these two
		// maps are joined, and a resolved path is only in that form by luck.
		aliases[partUUIDDir+"/"+entry.Name()] = parentDevice("/dev/" + filepath.Base(resolved))
	}
	return aliases, nil
}
