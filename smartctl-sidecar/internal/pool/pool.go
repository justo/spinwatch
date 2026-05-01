// Package pool discovers ZFS pool membership via blkid.
package pool

import (
	"bufio"
	"bytes"
	"os/exec"
	"strings"
)

// DiscoverPools runs blkid and returns a map of device path → pool name
// for all ZFS member devices found on the system.
func DiscoverPools() map[string]string {
	out, err := exec.Command("blkid", "-o", "export").Output()
	if err != nil || len(out) == 0 {
		return nil
	}
	return parseBlkidOutput(out)
}

func parseBlkidOutput(out []byte) map[string]string {
	result := make(map[string]string)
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

// parentDevice strips partition suffix from a device path.
// Examples: /dev/sda1 → /dev/sda, /dev/nvme0n1p1 → /dev/nvme0n1
func parentDevice(dev string) string {
	i := len(dev) - 1
	for i >= 0 && dev[i] >= '0' && dev[i] <= '9' {
		i--
	}
	if i >= len(dev)-1 {
		return dev
	}
	if dev[i] == 'p' && i > 0 && dev[i-1] >= '0' && dev[i-1] <= '9' {
		return dev[:i]
	}
	return dev[:i+1]
}
