//go:build linux

package capture

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"
	"unsafe"

	"github.com/justo/spinwatch/src/probe/internal/events"
	"golang.org/x/sys/unix"
)

// Supported reports whether this kernel and this container profile actually
// permit fanotify, by opening an fanotify fd and closing it again.
//
// This has to be a real syscall, not a capability-mask read: fanotify can be
// refused by an unsupported kernel (ENOSYS), a seccomp profile, or a missing
// CAP_SYS_ADMIN (EPERM), and only an attempt distinguishes them. The returned
// error is the raw errno so callers can tell those cases apart.
//
// Cheap and side-effect-free — no marks are added, so nothing is watched and
// no events are generated. Used by internal/preflight at startup.
func Supported() error {
	fd, err := unix.FanotifyInit(
		unix.FAN_CLOEXEC|unix.FAN_CLASS_NOTIF|unix.FAN_NONBLOCK,
		unix.O_RDONLY|unix.O_LARGEFILE,
	)
	if err != nil {
		return err
	}
	return unix.Close(fd)
}

// Run starts the fanotify listener loop. Blocks until ctx is cancelled.
//
// This is the one host-privilege boundary that lives outside internal/hostcmd:
// fanotify is driven by raw CAP_SYS_ADMIN syscalls (fanotify_init,
// fanotify_mark) on a long-lived fd, not a one-shot command, so it cannot be
// wrapped as a hostcmd function. Every privileged syscall the probe makes is
// confined to this file; hostcmd covers everything else.
func (r *Runner) Run(ctx context.Context) error {
	fd, err := unix.FanotifyInit(
		unix.FAN_CLOEXEC|unix.FAN_CLASS_NOTIF|unix.FAN_NONBLOCK,
		unix.O_RDONLY|unix.O_LARGEFILE,
	)
	if err != nil {
		return fmt.Errorf("fanotify_init: %w (need CAP_SYS_ADMIN)", err)
	}
	defer unix.Close(fd)

	// Watch first: the watcher baselines the mount table as it starts, so a
	// dataset mounted from here on is picked up even if it lands before the
	// startup marks go on.
	mountChanged := watchMountinfo(ctx, r.mountPollInterval, r.watchedFSType, r.log)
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

	for {
		if ctx.Err() != nil {
			return nil
		}

		// Marks move on this goroutine so every fanotify syscall stays on the
		// one fd owner; the epoll timeout bounds how long a mount change waits.
		select {
		case <-mountChanged:
			r.remarkPaths(fd)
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

// markEvents is the event mask every watch path is marked with. FAN_CLOSE_WRITE
// alongside FAN_MODIFY catches a write whose modify events were all coalesced.
const markEvents = unix.FAN_ACCESS | unix.FAN_MODIFY | unix.FAN_CLOSE_WRITE

// applyPaths marks each path on the fanotify fd, at Run start.
func (r *Runner) applyPaths(fd int, paths []string) {
	if len(paths) == 0 {
		r.log.Warn("fanotify: no watch paths — attribution will be empty until paths are available")
		return
	}
	marked := 0
	for _, path := range paths {
		err := unix.FanotifyMark(fd,
			unix.FAN_MARK_ADD|unix.FAN_MARK_FILESYSTEM,
			markEvents,
			unix.AT_FDCWD, path,
		)
		if err != nil {
			r.log.Warn("fanotify_mark failed", "path", path, "err", err)
		} else {
			marked++
		}
	}
	if marked > 0 {
		// Keep INFO to a one-line summary; the full watch-path list (can be
		// ~150 multi-KB entries) only goes to DEBUG.
		r.log.Info("fanotify watching", "marked", marked, "path_count", len(paths))
		r.log.Debug("fanotify watch paths", "paths", paths)
	}
}

// remarkPaths re-runs dataset discovery after a mount-table change and moves
// the marks to match. Only a change that touches a watched dataset logs — a
// mount elsewhere on the host (NFS, tmpfs, a container overlay) diffs to
// nothing and passes silently.
func (r *Runner) remarkPaths(fd int) {
	added, removed := r.syncMountTable()
	if len(added) == 0 && len(removed) == 0 {
		// Most mount activity on a NAS host is someone else's — a container
		// overlay, an NFS client. Detection stays at DEBUG so INFO only ever
		// carries a change that moved a watch path.
		r.log.Debug("mount table changed, watch paths unchanged")
		return
	}
	for _, path := range removed {
		// A FAN_MARK_FILESYSTEM mark dies with the superblock, so an unmounted
		// path is already unmarked — the error here is the normal case.
		if err := unix.FanotifyMark(fd,
			unix.FAN_MARK_REMOVE|unix.FAN_MARK_FILESYSTEM,
			markEvents, unix.AT_FDCWD, path,
		); err != nil {
			r.log.Debug("fanotify unmark failed", "path", path, "err", err)
		}
	}
	marked := 0
	for _, path := range added {
		if err := unix.FanotifyMark(fd,
			unix.FAN_MARK_ADD|unix.FAN_MARK_FILESYSTEM,
			markEvents, unix.AT_FDCWD, path,
		); err != nil {
			r.log.Warn("fanotify_mark failed", "path", path, "err", err)
		} else {
			marked++
		}
	}
	paths := r.WatchPaths()
	r.log.Info("fanotify watch paths changed",
		"added", marked, "removed", len(removed), "path_count", len(paths))
	r.log.Debug("fanotify watch paths", "paths", paths)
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
			Executable:    attr.Executable,
			ParentPID:     attr.ParentPID,
			ParentProcess: attr.ParentProcess,
			UserID:        attr.UserID,
			CgroupPath:    attr.CgroupPath,
			Runtime:       attr.Runtime,

			ContainerImage: attr.ContainerImage,
			ComposeProject: attr.ComposeProject,
			ComposeService: attr.ComposeService,
		}
		r.buf.Add(e)
	}
}
