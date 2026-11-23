package drives

import (
	"os"
	"path/filepath"
	"strings"
)

// IsRotational fails open: an unreadable /sys entry means assume HDD rather
// than silently drop the drive.
func IsRotational(devicePath string) bool {
	return isRotationalSys(devicePath, "/sys/block")
}

func isRotationalSys(devicePath, sysBlock string) bool {
	name := filepath.Base(devicePath)
	data, err := os.ReadFile(filepath.Join(sysBlock, name, "queue/rotational"))
	if err != nil {
		return true
	}
	return strings.TrimSpace(string(data)) == "1"
}

// Rotational reports whether a pool leaf's disk spins, with known=false when
// sysfs cannot say. Unlike IsRotational it does not fail open: it names SSDs.
func Rotational(device string) (rotational, known bool) {
	return rotationalSys(KernelName(device), sysBlockRoot())
}

func rotationalSys(name, sysBlock string) (rotational, known bool) {
	data, err := os.ReadFile(filepath.Join(sysBlock, name, "queue/rotational"))
	if err != nil {
		return false, false
	}
	switch strings.TrimSpace(string(data)) {
	case "1":
		return true, true
	case "0":
		return false, true
	}
	return false, false
}

// MonitorablePools returns the pools with at least one rotational member — the
// only pools SpinWatch can monitor (#143). pools is device → pool, from discovery.
func MonitorablePools(pools map[string]string, rotational func(string) bool) map[string]bool {
	monitorable := make(map[string]bool)
	for device, pool := range pools {
		if !monitorable[pool] && rotational(device) {
			monitorable[pool] = true
		}
	}
	return monitorable
}
