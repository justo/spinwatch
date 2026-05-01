//go:build linux

package fatrace

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// Run starts the fanotify listener. Uses FAN_MARK_FILESYSTEM so that writes
// from host processes (samba, NFS, rsync) are visible even though the ZFS paths
// are bind-mounted read-only into the container.
func (r *Runner) Run(ctx context.Context) error {
	if len(r.watchPaths) == 0 {
		r.log.Warn("fanotify: no watch paths configured — attribution disabled")
		<-ctx.Done()
		return nil
	}

	fd, err := unix.FanotifyInit(
		unix.FAN_CLOEXEC|unix.FAN_CLASS_NOTIF|unix.FAN_NONBLOCK,
		unix.O_RDONLY|unix.O_LARGEFILE,
	)
	if err != nil {
		return fmt.Errorf("fanotify_init: %w (need CAP_SYS_ADMIN)", err)
	}
	defer unix.Close(fd)

	marked := 0
	for _, path := range r.watchPaths {
		err := unix.FanotifyMark(fd,
			unix.FAN_MARK_ADD|unix.FAN_MARK_FILESYSTEM,
			unix.FAN_MODIFY|unix.FAN_CLOSE_WRITE,
			unix.AT_FDCWD, path,
		)
		if err != nil {
			r.log.Warn("fanotify_mark failed", "path", path, "err", err)
		} else {
			r.log.Info("fanotify watching", "path", path, "mode", "filesystem")
			marked++
		}
	}
	if marked == 0 {
		return fmt.Errorf("fanotify: all mark attempts failed — bind mounts present?")
	}

	epfd, err := unix.EpollCreate1(unix.EPOLL_CLOEXEC)
	if err != nil {
		return fmt.Errorf("epoll_create: %w", err)
	}
	defer unix.Close(epfd)

	if err := unix.EpollCtl(epfd, unix.EPOLL_CTL_ADD, fd, &unix.EpollEvent{
		Events: unix.EPOLLIN,
		Fd:     int32(fd),
	}); err != nil {
		return fmt.Errorf("epoll_ctl: %w", err)
	}

	buf := make([]byte, 4096*16) // 64 KB — holds ~2700 events
	epevents := make([]unix.EpollEvent, 8)

	for {
		if ctx.Err() != nil {
			return nil
		}

		n, err := unix.EpollWait(epfd, epevents, 250) // 250 ms timeout to check ctx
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
			return // malformed
		}
		offset += eventLen

		evFd := int(meta.Fd)
		if evFd < 0 {
			continue // FAN_NOFD — no path info
		}

		// Resolve path via /proc/self/fd before closing the event fd.
		path, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", evFd))
		unix.Close(evFd) // must close promptly to avoid fd exhaustion
		if err != nil || strings.HasPrefix(path, "/proc/") {
			continue
		}

		process := "unknown"
		if comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", meta.Pid)); err == nil {
			process = strings.TrimSpace(string(comm))
		}

		e := Event{
			Process: process,
			PID:     int(meta.Pid),
			Path:    path,
			At:      time.Now(),
		}
		r.buf.Add(e)
		r.log.Debug("fanotify event", "process", e.Process, "pid", e.PID, "path", e.Path)
	}
}
