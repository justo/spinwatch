package attribution

import (
	"bufio"
	"fmt"
	"os"
	"regexp"
	"strings"
)

var (
	cgroupV1RE = regexp.MustCompile(`\d+:[^:]*:/docker/([a-f0-9]{12,64})`)
	cgroupV2RE = regexp.MustCompile(`0::/system\.slice/docker-([a-f0-9]{12,64})\.scope`)
	// cgroupV2RelRE handles the private-cgroupns case: when the sidecar has its own
	// cgroup namespace (Docker default), the kernel renders sibling container cgroups
	// as relative paths — "0::/../<id>" — instead of the absolute "0::/docker/<id>".
	cgroupV2RelRE = regexp.MustCompile(`0::(?:/\.\.)+/([a-f0-9]{12,64})$`)
)

// ContainerID reads /proc/{pid}/cgroup and returns the Docker container ID
// if the process belongs to a container, or "" for bare system processes.
func ContainerID(pid int) string {
	path := fmt.Sprintf("/proc/%d/cgroup", pid)
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()

	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := scanner.Text()
		if m := cgroupV1RE.FindStringSubmatch(line); m != nil {
			return m[1]
		}
		if m := cgroupV2RE.FindStringSubmatch(line); m != nil {
			return m[1]
		}
		if m := cgroupV2RelRE.FindStringSubmatch(line); m != nil {
			return m[1]
		}
	}
	return ""
}

// ParseCgroupLine extracts a Docker container ID from a single cgroup line.
// Returns "" if the line does not match a Docker cgroup pattern.
func ParseCgroupLine(line string) string {
	line = strings.TrimSpace(line)
	if m := cgroupV1RE.FindStringSubmatch(line); m != nil {
		return m[1]
	}
	if m := cgroupV2RE.FindStringSubmatch(line); m != nil {
		return m[1]
	}
	if m := cgroupV2RelRE.FindStringSubmatch(line); m != nil {
		return m[1]
	}
	return ""
}
