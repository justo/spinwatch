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

// Supported opens an fanotify fd and closes it again, returning the raw errno.
// It has to be a real syscall rather than a capability-mask read: fanotify can
// be refused by an unsupported kernel (ENOSYS), a seccomp profile, or a missing
// CAP_SYS_ADMIN (EPERM), and only an attempt tells those apart. No marks are
// added, so nothing is watched and no events are generated.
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

// Run blocks until ctx is cancelled.
//
// This file is the one host-privilege boundary outside internal/hostcmd:
// fanotify drives raw CAP_SYS_ADMIN syscalls on a long-lived fd rather than a
// one-shot command, so it cannot be wrapped as a hostcmd function.
func (r *Runner) Run(ctx context.Context) error {
	fd, err := unix.FanotifyInit(
		unix.FAN_CLOEXEC|unix.FAN_CLASS_NOTIF|unix.FAN_NONBLOCK,
		unix.O_RDONLY|unix.O_LARGEFILE,
	)
	if err != nil {
		return fmt.Errorf("fanotify_init: %w (need CAP_SYS_ADMIN)", err)
	}
	defer unix.Close(fd)

	// Watch first: the baseline is taken here, so a dataset mounted before the
	// marks go on is still reported.
	mountChanged := watchMountinfo(ctx, r.mountinfoPath, r.mountPollInterval, r.watchedFSType, r.log)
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

	const epollTimeoutMillis = 250

	readBuf := make([]byte, 4096*16)
	ready := make([]unix.EpollEvent, 8)

	for {
		if ctx.Err() != nil {
			return nil
		}

		// Marks move here so every fanotify syscall stays on the fd's owner.
		select {
		case <-mountChanged:
			r.remarkPaths(fd)
		case <-r.resync:
			r.remarkPaths(fd)
		default:
		}

		readable, err := unix.EpollWait(epfd, ready, epollTimeoutMillis)
		if err != nil {
			if err == unix.EINTR {
				continue
			}
			return fmt.Errorf("epoll_wait: %w", err)
		}
		if readable == 0 {
			continue
		}
		bytesRead, err := unix.Read(fd, readBuf)
		if err != nil {
			if err == unix.EAGAIN {
				continue
			}
			return fmt.Errorf("fanotify read: %w", err)
		}
		r.processEvents(readBuf[:bytesRead])
	}
}

// markEvents is the mask every watch path is marked with.
const markEvents = unix.FAN_ACCESS | unix.FAN_MODIFY | unix.FAN_CLOSE_WRITE

// applyPaths marks each path on the fanotify fd, at Run start.
func (r *Runner) applyPaths(fd int, paths []string) {
	if len(paths) == 0 {
		r.log.Info("fanotify: no watch paths yet; marks are added as pools are discovered")
		return
	}
	marked := 0
	for _, path := range paths {
		if r.mark(fd, path) {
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

// mark adds one watch path. FAN_MARK_FILESYSTEM marks whatever filesystem the
// path resolves to, so a path that is not the watched type in our namespace —
// the container's own root, say — would watch the wrong thing and is skipped.
func (r *Runner) mark(fd int, path string) bool {
	var fs unix.Statfs_t
	if err := unix.Statfs(path, &fs); err != nil {
		r.log.Warn("fanotify_mark skipped: statfs failed", "path", path, "err", err)
		return false
	}
	if int64(fs.Type) != r.watchedFSMagic {
		r.log.Warn("fanotify_mark skipped: path is not "+r.watchedFSType+" in this container", "path", path, "fs_magic", fmt.Sprintf("%#x", fs.Type))
		return false
	}
	if err := unix.FanotifyMark(fd,
		unix.FAN_MARK_ADD|unix.FAN_MARK_FILESYSTEM,
		markEvents, unix.AT_FDCWD, path,
	); err != nil {
		r.log.Warn("fanotify_mark failed", "path", path, "err", err)
		return false
	}
	return true
}

// remarkPaths re-runs discovery after a mount change and moves the marks.
func (r *Runner) remarkPaths(fd int) {
	added, removed := r.syncMountTable()
	if len(added) == 0 && len(removed) == 0 {
		// A zfs mount that misses every watched dataset — a bind mount, another
		// pool — stays at DEBUG so INFO only carries real moves.
		r.log.Debug("mount table changed, watch paths unchanged")
		return
	}
	for _, path := range removed {
		// The mark died with the superblock, so an error here is the norm.
		if err := unix.FanotifyMark(fd,
			unix.FAN_MARK_REMOVE|unix.FAN_MARK_FILESYSTEM,
			markEvents, unix.AT_FDCWD, path,
		); err != nil {
			r.log.Debug("fanotify unmark failed", "path", path, "err", err)
		}
	}
	marked := 0
	for _, path := range added {
		if r.mark(fd, path) {
			marked++
		}
	}
	paths := r.WatchPaths()
	r.log.Info("fanotify watch paths changed",
		"added", marked, "removed", len(removed), "path_count", len(paths))
	r.log.Debug("fanotify watch paths", "paths", paths)
}

func (r *Runner) processEvents(data []byte) {
	r.mu.RLock()
	byDataset := r.byDataset
	r.mu.RUnlock()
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

		eventFD := int(meta.Fd)
		if eventFD < 0 {
			if meta.Mask&unix.FAN_Q_OVERFLOW != 0 {
				r.log.Warn("fanotify queue overflowed; events were lost")
			}
			continue
		}

		pid := int(meta.Pid)
		now := r.now()
		path, ops := r.coalescedPath(eventFD, pid, eventOps(meta.Mask), now, byDataset)
		unix.Close(eventFD)
		for _, op := range ops {
			r.buf.Add(r.attributedEvent(pid, path, op, now))
		}
	}
}

// eventOps keeps both ops of a merged kernel event: each op's seconds count on their own.
func eventOps(mask uint64) []string {
	var ops []string
	if mask&unix.FAN_ACCESS != 0 {
		ops = append(ops, "read")
	}
	if mask&(unix.FAN_MODIFY|unix.FAN_CLOSE_WRITE) != 0 {
		ops = append(ops, "write")
	}
	return ops
}

// coalescedPath returns the host path and the ops not yet recorded this second.
// Repeats are dropped before the readlink, which a mount id makes unnecessary.
func (r *Runner) coalescedPath(eventFD, pid int, ops []string, now time.Time, byDataset map[string][]hostMount) (string, []string) {
	mount, haveMount := mountOf(eventFD)
	key := coalesceKey{pid: pid, mount: mount}
	if haveMount {
		if ops = r.unseen(key, ops, now); len(ops) == 0 {
			return "", nil
		}
	}
	path, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", eventFD))
	if err != nil || strings.HasPrefix(path, "/proc/") {
		return "", nil
	}
	placed := false
	if haveMount {
		path, placed = r.hostPath(eventFD, pid, mount, path, byDataset)
	}
	// No mount id (pre-5.8 kernel), or a path the mount's other files may still be
	// placed beside: coalesce per file, so it cannot hide a placed event this second.
	if !placed {
		key.path = path
		if ops = r.unseen(key, ops, now); len(ops) == 0 {
			return "", nil
		}
	}
	for _, op := range ops {
		key.op = op
		r.coalesce.add(key)
	}
	return path, ops
}

func (r *Runner) unseen(key coalesceKey, ops []string, now time.Time) []string {
	var fresh []string
	for _, op := range ops {
		key.op = op
		if !r.coalesce.has(key, now) {
			fresh = append(fresh, op)
		}
	}
	return fresh
}

// hostPath places raw in the host's namespace (#454). The mount id comes from
// the event fd, so a mount already seen still resolves after its writer exits.
// It must run before eventFD is closed: the legacy id is read from it lazily.
func (r *Runner) hostPath(eventFD, pid int, mount mountKey, raw string, byDataset map[string][]hostMount) (string, bool) {
	if len(byDataset) == 0 {
		return raw, true
	}
	mnt := eventMount{key: mount, legacy: func() (uint64, bool) {
		if !mount.unique {
			return mount.id, true
		}
		return statxMountID(eventFD, unix.STATX_MNT_ID)
	}}
	path, ok := r.hostPaths.translate(pid, mnt, raw, byDataset, r.watchedFSType)
	if !ok {
		r.log.Debug("event path not placed on the host", "path", raw, "pid", pid, "mnt_id", mount.id)
	}
	return path, ok
}

func mountOf(fd int) (mountKey, bool) {
	if id, ok := statxMountID(fd, unix.STATX_MNT_ID_UNIQUE); ok {
		return mountKey{id: id, unique: true}, true
	}
	id, ok := statxMountID(fd, unix.STATX_MNT_ID)
	return mountKey{id: id}, ok
}

func statxMountID(fd, mask int) (uint64, bool) {
	var stx unix.Statx_t
	if err := unix.Statx(fd, "", unix.AT_EMPTY_PATH, mask, &stx); err != nil || stx.Mask&uint32(mask) == 0 {
		return 0, false
	}
	return stx.Mnt_id, true
}

// attributedEvent resolves the process identity behind an event. pid is 0 when
// the writing process is in a different PID namespace — host Samba/NFS seen
// from inside the container without pid:host — and attribution then returns
// zero values, but the path is still recorded for timing-based attribution.
func (r *Runner) attributedEvent(pid int, path, op string, now time.Time) events.Event {
	attributed := r.attributor.Attribute(pid)
	process := attributed.Name
	if process == "" {
		process = "unknown"
	}
	return events.Event{
		Process:       process,
		PID:           pid,
		ContainerID:   attributed.ContainerID,
		ContainerName: attributed.ContainerName,
		Path:          path,
		Op:            op,
		At:            now,
		CommandLine:   attributed.CommandLine,
		Executable:    attributed.Executable,
		ParentPID:     attributed.ParentPID,
		ParentProcess: attributed.ParentProcess,
		UserID:        attributed.UserID,
		CgroupPath:    attributed.CgroupPath,
		Runtime:       attributed.Runtime,

		ContainerImage: attributed.ContainerImage,
		ComposeProject: attributed.ComposeProject,
		ComposeService: attributed.ComposeService,
	}
}
