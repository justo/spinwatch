package drives

import (
	"regexp"
	"strings"
)

// These whole-disk names end in a digit, so a trailing digit cannot mark their
// partitions; a `p` does (nvme0n1p1, mmcblk0p1, md0p1, loop0p1, nbd0p1).
var digitEndedDisk = regexp.MustCompile(`^((?:.*/)?(?:nvme\d+n\d+|mmcblk\d+|md\d+|loop\d+|nbd\d+))(?:p\d+)?$`)
var separatedPartition = regexp.MustCompile(`^(.*\d)p\d+$`)

// ParentDevice maps a partition path to its whole disk: /dev/sda1 → /dev/sda,
// /dev/nvme0n1p2 → /dev/nvme0n1. A path that is already a whole disk is
// returned unchanged, which matters for raw-disk pools: zpool names their
// members /dev/nvme0n2 or /dev/sdk, with no partition suffix (#209).
//
// Shares its case list with parentDevice in src/core/server/src/poller/vdevState.ts
// (parent-device-cases.json). NVMe and mmcblk shapes are captured (#277).
func ParentDevice(device string) string {
	if match := digitEndedDisk.FindStringSubmatch(device); match != nil {
		return match[1]
	}
	if match := separatedPartition.FindStringSubmatch(device); match != nil {
		return match[1]
	}
	return strings.TrimRight(device, "0123456789")
}
