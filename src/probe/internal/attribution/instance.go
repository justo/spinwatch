package attribution

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/procstat"
	"github.com/justo/spinwatch/src/probe/internal/secretmask"
)

// InstanceMetadata holds optional process facts from an instance-checked proc read.
type InstanceMetadata struct {
	CommandLine    string
	ParentCommand  string
	UserID         *uint32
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

func (a *Attributor) Container(id string) ContainerInfo {
	return a.resolver.Resolve(id)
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
	// These reads share the existing pinned task and its before/after
	// checks. The parent's stat supplies both start time and comm in one read.
	info.UserID = readRealUID(task)
	if before.ppid > 0 {
		if stat, err := os.ReadFile(a.proc.file(before.ppid, "stat")); err == nil {
			if started, name, valid := parseParentStat(string(stat)); valid && started <= startTicks {
				info.ParentCommand = name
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
	if !ok || before != after {
		return InstanceMetadata{}
	}
	if info.CommandLine != "" || info.ParentCommand != "" || info.UserID != nil {
		info.CommandAt = time.Now()
	}
	return info
}

// Linux puts the real UID first, near the start of status. Avoid reading
// the long memory and capability lists for every short-lived worker.
func readRealUID(task *os.Root) *uint32 {
	f, err := task.Open("status")
	if err != nil {
		return nil
	}
	defer f.Close()
	var buf [512]byte
	n, _ := f.Read(buf[:])
	for line := range bytes.SplitSeq(buf[:n], []byte("\n")) {
		if rest, found := bytes.CutPrefix(line, []byte("Uid:")); found {
			fields := bytes.Fields(rest)
			if len(fields) != 4 {
				return nil
			}
			if value, err := strconv.ParseUint(string(fields[0]), 10, 32); err == nil {
				uid := uint32(value)
				return &uid
			}
			break
		}
	}
	return nil
}

type processStat struct {
	fingerprint string
	ppid        int
}

func parseParentStat(stat string) (uint64, string, bool) {
	start, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if start < 0 || end <= start {
		return 0, "", false
	}
	startTicks, err := procstat.StartTicks(stat)
	return startTicks, stat[start+1 : end], err == nil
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

func matchingStat(task *os.Root, startTicks uint64, comm string) (processStat, bool) {
	data, err := task.ReadFile("stat")
	if err != nil {
		return processStat{}, false
	}
	stat := string(data)
	start, end := strings.IndexByte(stat, '('), strings.LastIndexByte(stat, ')')
	if start < 0 || end <= start || stat[start+1:end] != comm {
		return processStat{}, false
	}
	ticks, err := procstat.StartTicks(stat)
	if err != nil || ticks != startTicks {
		return processStat{}, false
	}
	fields := strings.Fields(stat[end+1:])
	if len(fields) < 2 {
		return processStat{}, false
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil || ppid < 0 {
		return processStat{}, false
	}
	fingerprint := ""
	if len(fields) >= 51-2 {
		fingerprint = strings.Join(fields[45-3:51-2], " ")
	}
	// Layout changes can expose an exec that left comm unchanged.
	return processStat{fingerprint: fingerprint, ppid: ppid}, true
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
