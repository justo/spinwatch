package drives

import (
	"bufio"
	"bytes"
	"encoding/json"
	"log/slog"
	"os/exec"
	"strings"
)

// zfsMountOutput is the top-level structure returned by `zfs mount -j`.
type zfsMountOutput struct {
	OutputVersion zfsMountVersion       `json:"output_version"`
	Datasets      map[string]zfsDataset `json:"datasets"`
}

type zfsMountVersion struct {
	Command      string `json:"command"`
	VersionMajor int    `json:"vers_major"`
	VersionMinor int    `json:"vers_minor"`
}

type zfsDataset struct {
	Mountpoint string `json:"mountpoint"`
	Filesystem string `json:"filesystem"`
}

// DiscoverPools runs blkid and returns a map of device path → pool name
// for all ZFS member devices found on the system.
func DiscoverPools() map[string]string {
	out, err := exec.Command("blkid", "-o", "export").Output()
	if err != nil {
		slog.Warn("blkid failed — pool discovery unavailable", "err", err)
		return nil
	}
	if len(out) == 0 {
		return nil
	}
	result := parseBlkidOutput(out)
	slog.Debug("discovered ZFS pools", "count", len(result))
	return result
}

// DiscoverWatchPaths returns the actually-mounted ZFS dataset paths for all
// discovered pools, using `zfs mount -j`. Unlike `zfs list`, this reflects
// live mount state — datasets configured with a mountpoint but not currently
// mounted (e.g. after pool migration where two datasets share a mountpoint)
// are correctly excluded.
func DiscoverWatchPaths() []string {
	pools := DiscoverPools()
	if len(pools) == 0 {
		slog.Warn("no ZFS member devices found — watch paths will be empty")
		return nil
	}
	poolSet := make(map[string]bool)
	for _, pool := range pools {
		poolSet[pool] = true
	}

	out, err := exec.Command("zfs", "mount", "-j").Output()
	if err != nil {
		slog.Warn("zfs mount failed — watch path discovery unavailable", "err", err)
		return nil
	}
	if len(out) == 0 {
		return nil
	}

	var result zfsMountOutput
	if err := json.Unmarshal(out, &result); err != nil {
		slog.Warn("zfs mount output unparseable", "err", err)
		return nil
	}

	paths := watchPathsFromMount(result, poolSet)
	slog.Debug("discovered watch paths", "count", len(paths))
	return paths
}

// watchPathsFromMount filters a zfsMountOutput to mountpoints belonging to
// the given pool set. Extracted for testing without exec.
func watchPathsFromMount(result zfsMountOutput, pools map[string]bool) []string {
	var paths []string
	for dataset, info := range result.Datasets {
		pool, _, _ := strings.Cut(dataset, "/")
		if pools[pool] && info.Mountpoint != "" {
			paths = append(paths, info.Mountpoint)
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
