// Package discover finds spinning block devices via /sys/block.
package discover

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// RotationalDevices returns all /dev/sdX paths where the kernel reports
// rotational=1 (spinning HDD). SSDs, NVMe, and virtual devices report 0.
func RotationalDevices() ([]string, error) {
	return rotationalDevices("/sys/block")
}

func rotationalDevices(sysBlock string) ([]string, error) {
	pattern := filepath.Join(sysBlock, "*/queue/rotational")
	entries, err := filepath.Glob(pattern)
	if err != nil {
		return nil, fmt.Errorf("discover: glob %s: %w", pattern, err)
	}

	var devices []string
	for _, rotfile := range entries {
		data, err := os.ReadFile(rotfile)
		if err != nil {
			continue
		}
		if strings.TrimSpace(string(data)) != "1" {
			continue
		}
		// /sys/block/sdb/queue/rotational → /dev/sdb
		parts := strings.Split(filepath.ToSlash(rotfile), "/")
		// find the component after sysBlock's last segment
		for i, p := range parts {
			if p == "queue" && i > 0 {
				devices = append(devices, "/dev/"+parts[i-1])
				break
			}
		}
	}
	sort.Strings(devices)
	return devices, nil
}
