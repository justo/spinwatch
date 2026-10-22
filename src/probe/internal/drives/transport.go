package drives

import (
	"os"
	"path/filepath"
	"strings"
)

// Transport is how a drive is attached, which decides whether its power state
// can be read at all (#356). See the `internal/drives/transport.go` row.
type Transport string

const (
	TransportATA     Transport = "ata"
	TransportSCSI    Transport = "scsi"
	TransportNVMe    Transport = "nvme"
	TransportUnknown Transport = "unknown"
)

// KernelName maps a device path to its /sys/block name, following a stable
// /dev/disk/by-id/… link to the kernel name it currently points at.
func KernelName(device string) string {
	if resolved, err := filepath.EvalSymlinks(device); err == nil {
		device = resolved
	}
	return filepath.Base(device)
}

// Classify reads sysfs only — attributes the kernel cached at scan time — so it
// sends the drive nothing and is cheap enough to run per poll tick uncached.
func Classify(device string) Transport {
	return classifySys(device, sysBlockRoot())
}

func classifySys(device, sysBlock string) Transport {
	name := KernelName(device)
	if strings.HasPrefix(name, "nvme") {
		return TransportNVMe
	}
	if _, err := os.Stat(filepath.Join(sysBlock, name)); err != nil {
		return TransportUnknown
	}
	deviceDir := filepath.Join(sysBlock, name, "device")
	// UNVALIDATED(#355): SATA behind a SAS HBA's firmware SATL (mpt3sas) is unseen; if it
	// shows neither vendor ATA nor vpd_pg89 it reads UNSUPPORTED and loses power-state monitoring.
	if _, err := os.Stat(filepath.Join(deviceDir, "vpd_pg89")); err == nil {
		return TransportATA
	}
	vendor, err := os.ReadFile(filepath.Join(deviceDir, "vendor"))
	if err != nil {
		// No vendor (dm-, md) is no evidence of SCSI, so it keeps the ATA path.
		return TransportUnknown
	}
	if strings.TrimSpace(string(vendor)) == "ATA" {
		return TransportATA
	}
	return TransportSCSI
}
