package attribution

import (
	"bufio"
	"bytes"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// procReader reads richer per-PID signals from a /proc filesystem rooted at
// root (overridable in tests). Every method is best-effort: callers get a zero
// value when a file is missing or unreadable. No external commands are run —
// keeping the privileged container's exec surface flat (#15).
type procReader struct {
	root string
}

func newProcReader(root string) procReader {
	if root == "" {
		root = "/proc"
	}
	return procReader{root: root}
}

func (p procReader) file(pid int, name string) string {
	return filepath.Join(p.root, strconv.Itoa(pid), name)
}

// comm returns the kernel-truncated (15-char) process name.
func (p procReader) comm(pid int) string {
	data, err := os.ReadFile(p.file(pid, "comm"))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

// argv returns the process arguments as separate elements. /proc/<pid>/cmdline
// is NUL-separated with a trailing NUL; kernel threads have an empty cmdline.
func (p procReader) argv(pid int) []string {
	data, err := os.ReadFile(p.file(pid, "cmdline"))
	if err != nil || len(data) == 0 {
		return nil
	}
	parts := bytes.Split(bytes.TrimRight(data, "\x00"), []byte{0})
	args := make([]string, 0, len(parts))
	for _, arg := range parts {
		if len(arg) > 0 {
			args = append(args, string(arg))
		}
	}
	return args
}

// commandLine returns the full argv joined by spaces — the human-readable form,
// and the only form older cores understand. The join is lossy: an executable
// path containing a space (e.g. "/usr/lib/foo/Nimbus Vault Daemon") becomes
// indistinguishable from a binary plus arguments, which is why executable()
// exists alongside it.
func (p procReader) commandLine(pid int) string {
	return strings.Join(p.argv(pid), " ")
}

// executable returns argv[0] verbatim, with its internal spaces intact. Paired
// with the kernel-truncated comm it is what lets a consumer recover a process's
// full name instead of guessing at a whitespace boundary.
func (p procReader) executable(pid int) string {
	args := p.argv(pid)
	if len(args) == 0 {
		return ""
	}
	return args[0]
}

// parentPID returns 0 when unavailable.
func (p procReader) parentPID(pid int) int {
	data, err := os.ReadFile(p.file(pid, "stat"))
	if err != nil {
		return 0
	}
	return parsePPIDFromStat(string(data))
}

// parsePPIDFromStat pulls ppid out of a /proc/<pid>/stat line. The comm field
// (2) is parenthesised and may itself contain spaces and parens, so we scan
// from the LAST ')' to find the start of the fixed-width fields that follow.
func parsePPIDFromStat(stat string) int {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 || end+1 >= len(stat) {
		return 0
	}
	// After comm: fields[0]=state, fields[1]=ppid.
	fields := strings.Fields(stat[end+1:])
	if len(fields) < 2 {
		return 0
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return 0
	}
	return ppid
}

// userID returns the real UID from /proc/<pid>/status. A pointer is returned so
// a genuine uid 0 (root) stays distinct from "couldn't read it" (nil).
func (p procReader) userID(pid int) *int {
	statusFile, err := os.Open(p.file(pid, "status"))
	if err != nil {
		return nil
	}
	defer statusFile.Close()
	scanner := bufio.NewScanner(statusFile)
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "Uid:") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) >= 2 {
			if uid, err := strconv.Atoi(fields[1]); err == nil {
				return &uid
			}
		}
		return nil
	}
	return nil
}

// cgroupLines returns the raw lines of /proc/<pid>/cgroup, read once so the
// container id, cgroup path, and runtime can all be derived without re-opening
// the file.
func (p procReader) cgroupLines(pid int) []string {
	cgroupFile, err := os.Open(p.file(pid, "cgroup"))
	if err != nil {
		return nil
	}
	defer cgroupFile.Close()
	var lines []string
	scanner := bufio.NewScanner(cgroupFile)
	for scanner.Scan() {
		lines = append(lines, scanner.Text())
	}
	return lines
}

func containerIDFromLines(lines []string) string {
	for _, line := range lines {
		if id := parseCgroupLine(line); id != "" {
			return id
		}
	}
	return ""
}

// primaryCgroupPath returns the most useful cgroup path: the unified (v2)
// "0::<path>" hierarchy when present, else the path of the first line.
func primaryCgroupPath(lines []string) string {
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if strings.HasPrefix(line, "0::") {
			return strings.TrimPrefix(line, "0::")
		}
	}
	if len(lines) > 0 {
		if parts := strings.SplitN(strings.TrimSpace(lines[0]), ":", 3); len(parts) == 3 {
			return parts[2]
		}
	}
	return ""
}

// detectRuntime labels podman, containerd, k8s, lxc and bare systemd workloads
// too. A `.service` leaf decides first: TrueNAS always runs docker.service and
// containerd.service, and matching the substring ahead of it labelled those
// daemons containers (#280). A systemd-driver container is a `.scope`, so it
// still falls through.
//
// UNVALIDATED(#280): podman, kubernetes and lxc are still substring matches on
// paths nobody has seen here.
func detectRuntime(cgroupPath string) string {
	if cgroupPath == "" {
		return ""
	}
	if strings.HasSuffix(filepath.Base(cgroupPath), ".service") {
		return "systemd"
	}
	switch {
	case strings.Contains(cgroupPath, "docker"):
		return "docker"
	case strings.Contains(cgroupPath, "libpod"), strings.Contains(cgroupPath, "podman"):
		return "podman"
	case strings.Contains(cgroupPath, "containerd"):
		return "containerd"
	case strings.Contains(cgroupPath, "kubepods"):
		return "kubernetes"
	case strings.Contains(cgroupPath, "lxc"):
		return "lxc"
	case strings.Contains(cgroupPath, ".scope"), strings.Contains(cgroupPath, ".service"):
		return "systemd"
	default:
		return ""
	}
}
