//go:build linux

package capture

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"
	"unsafe"

	"github.com/justo/spinwatch/sidecar/internal/events"
	"github.com/justo/spinwatch/sidecar/internal/events/attribution"
	"golang.org/x/sys/unix"
)

// Run starts the fanotify listener loop. Blocks until ctx is cancelled.
// Requires CAP_SYS_ADMIN.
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
		Events: unix.EPOLLIN, Fd: int32(fd),
	}); err != nil {
		return fmt.Errorf("epoll_ctl: %w", err)
	}

	buf := make([]byte, 4096*16)
	epevents := make([]unix.EpollEvent, 8)

	for {
		if ctx.Err() != nil {
			return nil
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
		// pid:host). Process name and container attribution are unavailable in
		// that case; we still record the path for timing-based attribution.
		process := "unknown"
		var cid, containerName string
		if pid > 0 {
			if comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err == nil {
				process = strings.TrimSpace(string(comm))
			}
			cid = attribution.ContainerID(pid)
			if cid != "" {
				containerName = r.resolver.Resolve(cid)
			}
		}

		e := events.Event{
			Process:       process,
			PID:           pid,
			ContainerID:   cid,
			ContainerName: containerName,
			Path:          path,
			At:            time.Now(),
		}
		r.buf.Add(e)
		r.log.Debug("fanotify event", "process", e.Process, "pid", e.PID, "path", e.Path, "container_id", e.ContainerID, "container_name", e.ContainerName)
	}
}
