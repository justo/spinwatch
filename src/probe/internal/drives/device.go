package drives

import "regexp"

// An NVMe namespace ends in digits without being a partition, so it cannot be
// told from one by shape alone — see parentDevice.
var nvmeNamespace = regexp.MustCompile(`^(.*nvme\d+n\d+)(?:p\d+)?$`)

// parentDevice maps a partition path to its whole disk: /dev/sda1 → /dev/sda,
// /dev/nvme0n1p2 → /dev/nvme0n1. A path that is already a whole disk is
// returned unchanged.
//
// NVMe needs the explicit case because /dev/nvme0n1 IS the disk, and stripping
// its trailing digits yields /dev/nvme0n, which does not exist. The mapping
// joins zpool vdevs to drives (#209), where a raw-disk pool names a namespace
// with no partition suffix.
//
// Kept in step with parentDevice in src/core/server/src/poller/vdevState.ts.
//
// UNVALIDATED(#277): `sdX1` and `vdaN` are observed (testdata/zpool); the NVMe
// and mmcblk shapes are still the ones we expect TrueNAS to present. Must agree
// with the TypeScript twin; neither side is driven by a shared fixture.
// ParentDevice is parentDevice for callers outside this package.
func ParentDevice(device string) string { return parentDevice(device) }

func parentDevice(device string) string {
	if match := nvmeNamespace.FindStringSubmatch(device); match != nil {
		return match[1]
	}
	lastNonDigit := len(device) - 1
	for lastNonDigit >= 0 && isDigit(device[lastNonDigit]) {
		lastNonDigit--
	}
	if lastNonDigit >= len(device)-1 {
		return device
	}
	// mmcblk0p1, md0p1, loop0p1: a `p` after a digit separates the partition
	// number. Without this they strip to /dev/mmcblk0p, which exists nowhere.
	if device[lastNonDigit] == 'p' && lastNonDigit > 0 && isDigit(device[lastNonDigit-1]) {
		return device[:lastNonDigit]
	}
	return device[:lastNonDigit+1]
}

func isDigit(c byte) bool { return c >= '0' && c <= '9' }
