// Package pool discovers ZFS pool membership for block devices via blkid.
package pool

import (
	"bufio"
	"bytes"
	"os/exec"
	"strings"
)

// DiscoverPools runs blkid and returns a map of whole-device path → ZFS pool name.
// e.g. {"/dev/sda": "data", "/dev/sdd": "archive"}
// Returns nil if blkid is unavailable or produces no output.
func DiscoverPools() map[string]string {
	out, err := exec.Command("blkid", "-o", "export").Output()
	if err != nil || len(out) == 0 {
		return nil
	}
	return parseBlkidOutput(out)
}

// parseBlkidOutput parses the KEY=VALUE output of `blkid -o export` and
// returns a map of whole-device path → pool name for ZFS member partitions.
func parseBlkidOutput(out []byte) map[string]string {
	result := make(map[string]string)

	// Each device is a blank-line-separated stanza of KEY=VALUE pairs.
	stanzas := bytes.Split(out, []byte("\n\n"))
	for _, stanza := range stanzas {
		var devname, label, fstype string
		scanner := bufio.NewScanner(bytes.NewReader(bytes.TrimSpace(stanza)))
		for scanner.Scan() {
			key, val, ok := strings.Cut(scanner.Text(), "=")
			if !ok {
				continue
			}
			switch key {
			case "DEVNAME":
				devname = val
			case "LABEL":
				label = val
			case "TYPE":
				fstype = val
			}
		}
		if fstype == "zfs_member" && label != "" && devname != "" {
			result[parentDevice(devname)] = label
		}
	}
	return result
}

// parentDevice strips a trailing partition suffix from a device path.
//   /dev/sda1      → /dev/sda     (sata/scsi: digits only)
//   /dev/nvme0n1p1 → /dev/nvme0n1 (nvme/mmc: p + digits)
//   /dev/sda       → /dev/sda     (whole device, unchanged)
func parentDevice(dev string) string {
	i := len(dev) - 1
	for i >= 0 && dev[i] >= '0' && dev[i] <= '9' {
		i--
	}
	if i >= len(dev)-1 {
		return dev // no trailing digits
	}
	// For nvme/mmcblk style: strip the 'p' separator too when preceded by a digit
	if dev[i] == 'p' && i > 0 && dev[i-1] >= '0' && dev[i-1] <= '9' {
		return dev[:i]
	}
	return dev[:i+1]
}
