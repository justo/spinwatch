package docker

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
	}
	return ""
}

// ParseCgroupLine extracts a Docker container ID from a single cgroup line.
// Returns "" if the line does not match a Docker cgroup pattern.
func ParseCgroupLine(line string) string {
	if m := cgroupV1RE.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
		return m[1]
	}
	if m := cgroupV2RE.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
		return m[1]
	}
	return ""
}
