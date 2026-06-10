//go:build linux

package capture

import (
	"context"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"
	"unsafe"

	"github.com/justo/spinwatch/probe/internal/events"
	"golang.org/x/sys/unix"
)

// Run starts the fanotify listener loop. Blocks until ctx is cancelled.
// Requires CAP_SYS_ADMIN.
func (r *Runner) Run(ctx context.Context) error {
	fd, err := unix.FanotifyInit(
		unix.FAN_CLOEXEC|unix.FAN_CLASS_NOTIF|unix.FAN_NONBLOCK,
		unix.O_RDONLY|unix.O_LARGEFILE,
	)
	if err != nil {
		return fmt.Errorf("fanotify_init: %w (need CAP_SYS_ADMIN)", err)
	}
	defer unix.Close(fd)

	r.setMountTable(r.discoverFn())
	r.applyPaths(fd, r.WatchPaths())

	epfd, err := unix.EpollCreate1(unix.EPOLL_CLOEXEC)
	if err != nil {
		return fmt.Errorf("epoll_create: %w", err)
	}
	defer unix.Close(epfd)

	if err := unix.EpollCtl(epfd, unix.EPOLL_CTL_ADD, fd, &unix.EpollEvent{
		Events: unix.EPOLLIN, Fd: int32(fd),
	}); err != nil {
		return fmt.Errorf("epoll_ctl: %w", err)
	}

	buf := make([]byte, 4096*16)
	epevents := make([]unix.EpollEvent, 8)
	rediscoverCh := make(chan struct{}, 1)
	go func() {
		for ctx.Err() == nil {
			r.watchMountInfo(ctx, rediscoverCh, "/proc/self/mountinfo")
			if ctx.Err() != nil {
				return
			}
			r.log.Warn("mountinfo watcher exited unexpectedly, restarting in 30s")
			select {
			case <-time.After(30 * time.Second):
			case <-ctx.Done():
			}
		}
	}()

	for {
		if ctx.Err() != nil {
			return nil
		}

		select {
		case <-rediscoverCh:
			newTable := r.discoverFn()
			if !pathsEqual(r.WatchPaths(), mountpointKeys(newTable)) {
				r.log.Info("mount table changed, resubscribing fanotify watches")
				r.setMountTable(newTable)
				r.applyPaths(fd, r.WatchPaths())
			}
		default:
		}

		n, err := unix.EpollWait(epfd, epevents, 250)
		if err != nil {
			if err == unix.EINTR {
				continue
			}
			return fmt.Errorf("epoll_wait: %w", err)
		}
		if n == 0 {
			continue
		}
		nr, err := unix.Read(fd, buf)
		if err != nil {
			if err == unix.EAGAIN {
				continue
			}
			return fmt.Errorf("fanotify read: %w", err)
		}
		r.processEvents(buf[:nr])
	}
}

// watchMountInfo polls the file at path (normally /proc/self/mountinfo) and sends
// on ch whenever the mount table changes. Returns on ctx cancellation or poll error.
func (r *Runner) watchMountInfo(ctx context.Context, ch chan<- struct{}, path string) {
	f, err := os.Open(path)
	if err != nil {
		r.log.Warn("mountinfo watcher: cannot open — mount changes will not trigger rediscovery", "err", err)
		return
	}
	defer f.Close()

	pfd := []unix.PollFd{{Fd: int32(f.Fd()), Events: unix.POLLPRI}}
	for {
		if ctx.Err() != nil {
			return
		}
		n, err := unix.Poll(pfd, 250)
		if err != nil {
			if err == unix.EINTR {
				continue
			}
			r.log.Warn("mountinfo watcher: poll error", "err", err)
			return
		}
		if n == 0 {
			continue
		}
		select {
		case ch <- struct{}{}:
		default:
		}
	}
}

// pathsEqual reports whether a and b contain the same strings (order-independent).
func pathsEqual(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	as := append([]string(nil), a...)
	bs := append([]string(nil), b...)
	sort.Strings(as)
	sort.Strings(bs)
	for i := range as {
		if as[i] != bs[i] {
			return false
		}
	}
	return true
}

// applyPaths marks each path on the fanotify fd. FAN_MARK_FILESYSTEM is idempotent
// for already-watched filesystems, so this is safe to call on each rediscovery.
func (r *Runner) applyPaths(fd int, paths []string) {
	if len(paths) == 0 {
		r.log.Warn("fanotify: no watch paths — attribution will be empty until paths are available")
		return
	}
	marked := 0
	for _, path := range paths {
		err := unix.FanotifyMark(fd,
			unix.FAN_MARK_ADD|unix.FAN_MARK_FILESYSTEM,
			unix.FAN_ACCESS|unix.FAN_MODIFY|unix.FAN_CLOSE_WRITE,
			unix.AT_FDCWD, path,
		)
		if err != nil {
			r.log.Warn("fanotify_mark failed", "path", path, "err", err)
		} else {
			marked++
		}
	}
	if marked > 0 {
		r.log.Info("fanotify watching", "paths", paths, "marked", marked)
	}
}

func (r *Runner) processEvents(data []byte) {
	metaSize := int(unsafe.Sizeof(unix.FanotifyEventMetadata{}))
	for offset := 0; offset+metaSize <= len(data); {
		meta := (*unix.FanotifyEventMetadata)(unsafe.Pointer(&data[offset]))
		if meta.Vers != unix.FANOTIFY_METADATA_VERSION {
			r.log.Warn("unexpected fanotify metadata version", "vers", meta.Vers)
			return
		}
		eventLen := int(meta.Event_len)
		if eventLen < metaSize {
			return
		}
		offset += eventLen

		evFd := int(meta.Fd)
		if evFd < 0 {
			continue
		}

		path, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", evFd))
		unix.Close(evFd)
		if err != nil || strings.HasPrefix(path, "/proc/") {
			continue
		}

		// A merged kernel event can carry both read and write bits; writes win
		// because they are the stronger attribution signal.
		op := "read"
		if meta.Mask&(unix.FAN_MODIFY|unix.FAN_CLOSE_WRITE) != 0 {
			op = "write"
		}

		pid := int(meta.Pid)
		now := time.Now()

		// Coalesce consecutive duplicates before attribution: sequential reads
		// of one file emit a FAN_ACCESS event per read() syscall, which would
		// flood the buffer (and hammer /proc) during streaming. One event per
		// (pid, path, op) per second retains attribution value at a fraction
		// of the volume.
		if pid == r.lastPID && path == r.lastPath && op == r.lastOp && now.Sub(r.lastAt) < time.Second {
			continue
		}
		r.lastPID, r.lastPath, r.lastOp, r.lastAt = pid, path, op, now
		// PID is 0 when the writing process is in a different PID namespace
		// (e.g. host Samba/NFS processes seen from inside the container without
		// pid:host). Attribution returns zero values in that case; we still
		// record the path for timing-based attribution.
		attr := r.attributor.Attribute(pid)
		process := attr.Name
		if process == "" {
			process = "unknown"
		}

		e := events.Event{
			Process:       process,
			PID:           pid,
			ContainerID:   attr.ContainerID,
			ContainerName: attr.ContainerName,
			Path:          path,
			Op:            op,
			At:            now,
			CommandLine:   attr.CommandLine,
			ParentPID:     attr.ParentPID,
			ParentProcess: attr.ParentProcess,
			UserID:        attr.UserID,
			CgroupPath:    attr.CgroupPath,
			Runtime:       attr.Runtime,
		}
		r.buf.Add(e)
	}
}
