package drives

import (
	"fmt"
	"os"
	"path/filepath"
)

// sgDeviceFor resolves a disk's SCSI generic handle: openSeaChest opens
// /dev/sg<N> (#238), never the block device. See internal/drives row.
func sgDeviceFor(device string) (string, error) {
	return sgDeviceForSys(device, "/sys/block")
}

func sgDeviceForSys(device, sysBlock string) (string, error) {
	name := filepath.Base(device)
	dir := filepath.Join(sysBlock, name, "device", "scsi_generic")
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) == 0 {
		return "", fmt.Errorf("no scsi_generic handle for %s", device)
	}
	return "/dev/" + entries[0].Name(), nil
}
