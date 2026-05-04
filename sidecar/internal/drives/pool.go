package drives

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

// DiscoverWatchPaths returns all ZFS dataset mount points for all discovered
// pools, derived from blkid + zfs list. Used to configure the fanotify watch
// set and to validate event query path prefixes.
func DiscoverWatchPaths() []string {
	pools := DiscoverPools()
	poolSet := make(map[string]bool)
	for _, pool := range pools {
		poolSet[pool] = true
	}
	var paths []string
	for pool := range poolSet {
		out, err := exec.Command("zfs", "list", "-H", "-r", "-o", "mountpoint", pool).Output()
		if err != nil {
			continue
		}
		for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
			mp := strings.TrimSpace(line)
			if mp != "" && mp != "none" && mp != "-" {
				paths = append(paths, mp)
			}
		}
	}
	return paths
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
