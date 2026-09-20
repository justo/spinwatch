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

// errDeviceGone is the opposite verdict, and must stay distinct from it: a
// drive pulled, renamed or not yet enumerated takes its whole /sys/block entry
// with it, and reading that as "this device has no sg handle" would retire EPC
// for the drive that comes back in its place until the probe restarts.
var errDeviceGone = errors.New("device not present in sysfs")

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

// UNVALIDATED(#280): the path and the single entry under it are confirmed on a
// real SCSI stack (virtio-scsi, one sg per disk) but not on this array's HBA.
// errNoSGHandle is permanent, so a layout difference retires EPC for the drive
// until the probe restarts.
func sgDeviceForSys(device, sysBlock string) (string, error) {
	name := filepath.Base(device)
	dir := filepath.Join(sysBlock, name, "device", "scsi_generic")
	entries, err := os.ReadDir(dir)
	if err == nil && len(entries) > 0 {
		return "/dev/" + entries[0].Name(), nil
	}
	if err != nil {
		if _, statErr := os.Stat(filepath.Join(sysBlock, name)); statErr != nil {
			return "", fmt.Errorf("%w: %s", errDeviceGone, device)
		}
		if !os.IsNotExist(err) {
			// The block device is there and sysfs still would not answer —
			// EACCES, EIO mid-rescan. Retryable, not a verdict about the drive.
			return "", fmt.Errorf("reading %s: %w", dir, err)
		}
	}
	return "", fmt.Errorf("%w for %s", errNoSGHandle, device)
}
