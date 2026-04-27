// Package docker attributes wake events to Docker containers via /proc cgroup files.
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

// ContainerID returns the Docker container ID for the given PID by reading
// /proc/{pid}/cgroup. Returns empty string if the process is not in a container
// or if the cgroup file is unreadable (e.g. process already exited).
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

// ParseCgroupLine is exported for testing without touching /proc.
func ParseCgroupLine(line string) string {
	if m := cgroupV1RE.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
		return m[1]
	}
	if m := cgroupV2RE.FindStringSubmatch(strings.TrimSpace(line)); m != nil {
		return m[1]
	}
	return ""
}
