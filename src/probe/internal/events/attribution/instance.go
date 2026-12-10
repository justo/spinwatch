package attribution

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/procstat"
	"github.com/justo/spinwatch/src/probe/internal/secretmask"
)

// InstanceMetadata contains only masked argv and independently verified cgroup information.
type InstanceMetadata struct {
	CommandLine    string
	CommandAt      time.Time
	ContainerID    string
	CgroupPath     string
	CgroupVerified bool
}

type ContainerCgroup struct{ ID, Path string }

const hostCgroupRoot = "/proc/1/root/sys/fs/cgroup"

func (a *Attributor) ReadInstance(pid int, startTicks uint64, comm string, cgroupID uint64, command, container bool) InstanceMetadata {
	return a.readInstance(pid, startTicks, comm, cgroupID, command, container, hostCgroupRoot)
}

func (a *Attributor) ContainerName(id string) string {
	return a.resolver.Resolve(id).Name
}

func (a *Attributor) ContainerCgroups() map[uint64]ContainerCgroup {
	return containerCgroups(hostCgroupRoot)
}

func containerCgroups(root string) map[uint64]ContainerCgroup {
	ids := make(map[uint64]ContainerCgroup)
	for _, parent := range []string{"system.slice", "docker"} {
		entries, _ := os.ReadDir(filepath.Join(root, parent))
		for _, entry := range entries {
			id := parseCgroupLine("0::/" + parent + "/" + entry.Name())
			if id == "" || !entry.IsDir() || (entry.Name() != id && entry.Name() != "docker-"+id+".scope") {
				continue
			}
			if info, err := entry.Info(); err == nil {
				if stat, ok := info.Sys().(*syscall.Stat_t); ok {
					ids[stat.Ino] = ContainerCgroup{ID: id, Path: "/" + parent + "/" + entry.Name()}
				}
			}
		}
	}
	return ids
}

func (a *Attributor) readInstance(pid int, startTicks uint64, comm string, cgroupID uint64, command, container bool, cgroupRoot string) InstanceMetadata {
	if pid <= 0 {
		return InstanceMetadata{}
	}
	// Pin the proc directory so PID reuse between reads cannot switch tasks.
	task, err := os.OpenRoot(a.proc.file(pid, ""))
	if err != nil {
		return InstanceMetadata{}
	}
	defer task.Close()

	before, ok := matchingStat(task, startTicks, comm)
	if !ok {
		return InstanceMetadata{}
	}
	var info InstanceMetadata
	var group string
	if cgroupID != 0 {
		group = readCgroup(task)
		if path := strings.TrimPrefix(group, "0::"); filepath.IsAbs(path) && filepath.Clean(path) == path {
			if node, err := os.Stat(filepath.Join(cgroupRoot, path)); err == nil {
				stat, ok := node.Sys().(*syscall.Stat_t)
				if ok && stat.Ino != cgroupID {
					return InstanceMetadata{}
				}
				if ok && container {
					info.CgroupVerified = true
					info.ContainerID = parseCgroupLine(group)
					info.CgroupPath = path
				}
			}
		}
	}
	if command {
		info.CommandLine = readInstanceCommand(task)
	}
	if group != "" && group != readCgroup(task) {
		return InstanceMetadata{}
	}
	after, ok := matchingStat(task, startTicks, comm)
	if !ok {
		return InstanceMetadata{}
	}
	if before != after {
		info.CommandLine = ""
	} else if info.CommandLine != "" {
		info.CommandAt = time.Now()
	}
	return info
}

func readCgroup(task *os.Root) string {
	data, err := task.ReadFile("cgroup")
	if err != nil {
		return ""
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		if strings.HasPrefix(line, "0::/") {
			return line
		}
	}
	return ""
}

func matchingStat(task *os.Root, startTicks uint64, comm string) (string, bool) {
	data, err := task.ReadFile("stat")
	if err != nil {
		return "", false
	}
	stat := string(data)
	start, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if start < 0 || end <= start || stat[start+1:end] != comm {
		return "", false
	}
	ticks, err := procstat.StartTicks(stat)
	if err != nil || ticks != startTicks {
		return "", false
	}
	fields := strings.Fields(stat[end+1:])
	if len(fields) < 51-2 {
		return "", true
	}
	// Layout changes can expose an exec that left comm unchanged.
	return strings.Join(fields[45-3:51-2], " "), true
}

func readInstanceCommand(task *os.Root) string {
	cmdline, err := task.Open("cmdline")
	if err != nil {
		return ""
	}
	defer cmdline.Close()
	const limit = 16 << 10
	args, err := io.ReadAll(io.LimitReader(cmdline, limit+1))
	if err != nil {
		return ""
	}
	if len(args) > limit {
		// A partial argument may hide the syntax the masker needs to recognise a secret.
		args = args[:bytes.LastIndexByte(args[:limit], 0)+1]
	}
	argv := maskedArgv(args)
	if len(argv) == 1 {
		// setproctitle can replace the whole argument list with a single string.
		return secretmask.Command(argv[0])
	}
	return strings.Join(argv, " ")
}
