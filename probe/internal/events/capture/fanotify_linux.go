//go:build linux

package capture

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"
	"unsafe"

	"github.com/justo/spinwatch/probe/internal/events"
	"golang.org/x/sys/unix"
)

const rediscoverInterval = 5 * time.Minute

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

	paths := r.discoverFn()
	r.setPaths(paths)
	r.applyPaths(fd, paths)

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
	rediscover := time.NewTicker(rediscoverInterval)
	defer rediscover.Stop()

	for {
		if ctx.Err() != nil {
			return nil
		}

		select {
		case <-rediscover.C:
			newPaths := r.discoverFn()
			r.setPaths(newPaths)
			r.applyPaths(fd, newPaths)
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
			unix.FAN_MODIFY|unix.FAN_CLOSE_WRITE,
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

		pid := int(meta.Pid)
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
			At:            time.Now(),
		}
		r.buf.Add(e)
		r.log.Debug("fanotify event", "process", e.Process, "pid", e.PID, "path", e.Path, "container_id", e.ContainerID, "container_name", e.ContainerName)
	}
}
