// Package inventory queries disk identity info via smartctl.
package inventory

import (
	"encoding/json"
	"os/exec"
)

type DiskInfo struct {
	Device string
	Model  string
	Serial string
}

// InventoryFn is injectable for testing.
type InventoryFn func(device string) (DiskInfo, error)

type smartctlIdentity struct {
	ModelName    string `json:"model_name"`
	SerialNumber string `json:"serial_number"`
}

// Parse extracts DiskInfo from `smartctl -j -i` JSON output.
// Exported so tests can feed fixture JSON directly.
func Parse(device string, out []byte) DiskInfo {
	var result smartctlIdentity
	// Best-effort: if JSON is malformed or fields absent, return empty strings.
	json.Unmarshal(out, &result) //nolint:errcheck
	return DiskInfo{
		Device: device,
		Model:  result.ModelName,
		Serial: result.SerialNumber,
	}
}

// DefaultInventory runs smartctl to get drive identity. Uses -n never so it
// wakes sleeping drives if needed — acceptable at daemon startup (runs once).
// Requires SYS_RAWIO capability and uses -d sat for SAT passthrough in Docker.
func DefaultInventory(device string) (DiskInfo, error) {
	cmd := exec.Command("smartctl", "-j", "-d", "sat", "-n", "never", "-i", device)
	out, _ := cmd.Output() // non-zero exit is normal for -i on some drives
	return Parse(device, out), nil
}
