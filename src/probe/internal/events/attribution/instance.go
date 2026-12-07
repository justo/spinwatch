package attribution

import (
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/justo/spinwatch/src/probe/internal/procstat"
)

// ContainerForInstance bypasses the PID-only cache and checks the process around the cgroup read.
func (a *Attributor) ContainerForInstance(pid int, startTicks uint64, comm string, cgroupID uint64) string {
	return a.containerForInstance(pid, startTicks, comm, cgroupID, "/proc/1/root/sys/fs/cgroup")
}

func (a *Attributor) containerForInstance(pid int, startTicks uint64, comm string, cgroupID uint64, cgroupRoot string) string {
	matches := func() bool {
		stat, err := os.ReadFile(a.proc.file(pid, "stat"))
		if err != nil {
			return false
		}
		observed, err := procstat.StartTicks(string(stat))
		return err == nil && observed == startTicks && a.proc.comm(pid) == comm
	}
	if pid <= 0 || cgroupID == 0 || !matches() {
		return ""
	}
	for _, line := range a.proc.cgroupLines(pid) {
		path, ok := strings.CutPrefix(line, "0::/")
		if !ok {
			continue
		}
		id := containerIDFromLines([]string{line})
		if id == "" || !matches() {
			return ""
		}
		info, err := os.Stat(filepath.Join(cgroupRoot, filepath.Clean("/"+path)))
		if err != nil {
			return ""
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if ok && stat.Ino == cgroupID {
			return a.resolver.Resolve(id).Name
		}
		return ""
	}
	return ""
}
