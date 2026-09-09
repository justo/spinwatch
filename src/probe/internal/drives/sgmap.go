package drives

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// errNoSGHandle is a property of the device, not a transient fault: an NVMe
// drive never grows a scsi_generic entry, so EPCCache stops asking.
var errNoSGHandle = errors.New("no scsi_generic handle")

// sysBlockRoot is overridable only so test/hostsim can drive the real read
// path against a fixture tree, the same role SPINWATCH_SMARTCTL_TIMEOUT plays
// for hostcmd. Unset in production.
func sysBlockRoot() string {
	if root := os.Getenv("SPINWATCH_SYS_BLOCK"); root != "" {
		return root
	}
	return "/sys/block"
}

// sgDeviceFor resolves a disk's SCSI generic handle: openSeaChest opens
// /dev/sg<N> (#238), never the block device. See internal/drives row.
func sgDeviceFor(device string) (string, error) {
	return sgDeviceForSys(device, sysBlockRoot())
}

func sgDeviceForSys(device, sysBlock string) (string, error) {
	name := filepath.Base(device)
	dir := filepath.Join(sysBlock, name, "device", "scsi_generic")
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) == 0 {
		return "", fmt.Errorf("%w for %s", errNoSGHandle, device)
	}
	return "/dev/" + entries[0].Name(), nil
}
