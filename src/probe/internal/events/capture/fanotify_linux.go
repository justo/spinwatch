//go:build linux

package capture

import (
	"context"
	"errors"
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
	// After a restart the table predates mounts made during the backoff, and
	// the fresh baseline already contains them, so no change would report them.
	r.Resync()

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
			r.flushListings(time.Now())
			continue
		}
		bytesRead, err := unix.Read(fd, readBuf)
		if err != nil {
			if err == unix.EAGAIN {
				continue
			}
			return fmt.Errorf("fanotify read: %w", err)
		}
		if err := r.processEvents(readBuf[:bytesRead]); err != nil {
			return err
		}
		r.flushListings(time.Now())
	}
}

func (r *Runner) flushListings(now time.Time) {
	for _, batch := range r.listings.due(now) {
		r.buf.Add(batch)
	}
}

// markEvents is the mask every watch path is marked with. FAN_ONDIR makes a
// readdir post FAN_ACCESS on the directory: a walk (find, a media scan) can
// wake a pool without reading a single file (#613). listings.go throttles them.
const markEvents = unix.FAN_ACCESS | unix.FAN_MODIFY | unix.FAN_CLOSE_WRITE | unix.FAN_ONDIR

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

// processEvents fails on a record it cannot parse: the rest of the batch, and
// each later one, would be lost the same way, so the sensor has to fail visibly.
func (r *Runner) processEvents(data []byte) error {
	r.mu.RLock()
	byDataset := r.byDataset
	r.mu.RUnlock()
	metaSize := int(unsafe.Sizeof(unix.FanotifyEventMetadata{}))
	for offset := 0; offset+metaSize <= len(data); {
		meta := (*unix.FanotifyEventMetadata)(unsafe.Pointer(&data[offset]))
		if meta.Vers != unix.FANOTIFY_METADATA_VERSION {
			// The fd field cannot be trusted in a layout we do not know, so
			// nothing in this batch is closed: a wrong close is worse than a leak.
			return fmt.Errorf("fanotify metadata version %d, want %d", meta.Vers, unix.FANOTIFY_METADATA_VERSION)
		}
		eventLen := int(meta.Event_len)
		if eventLen < metaSize {
			if meta.Fd >= 0 {
				unix.Close(int(meta.Fd))
			}
			return fmt.Errorf("fanotify event length %d is shorter than its metadata (%d)", eventLen, metaSize)
		}
		offset += eventLen

		eventFD := int(meta.Fd)
		if eventFD < 0 {
			if meta.Mask&unix.FAN_Q_OVERFLOW != 0 {
				r.buf.NoteOverflow()
				r.log.Warn("fanotify queue overflowed; events were lost")
			}
			continue
		}

		if isDir(eventFD) {
			r.listDir(eventFD, int(meta.Pid), byDataset)
			unix.Close(eventFD)
			continue
		}

		path, err := r.eventPath(eventFD, int(meta.Pid), byDataset)
		unix.Close(eventFD)
		if err != nil {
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
		if r.isRepeat(pid, path, op, now) {
			continue
		}
		r.buf.Add(r.attributedEvent(pid, path, op, now))
	}
	return nil
}

// The kernel does not set FAN_ONDIR in a non-FID group's event mask.
func isDir(fd int) bool {
	var st unix.Stat_t
	return unix.Fstat(fd, &st) == nil && st.Mode&unix.S_IFMT == unix.S_IFDIR
}

func (r *Runner) eventPath(eventFD, pid int, byDataset map[string][]hostMount) (string, error) {
	raw, err := os.Readlink(fmt.Sprintf("/proc/self/fd/%d", eventFD))
	if err != nil {
		return "", err
	}
	if strings.HasPrefix(raw, "/proc/") {
		return "", errProcPath
	}
	return r.hostPath(eventFD, pid, raw, byDataset), nil
}

var errProcPath = errors.New("event on /proc")

// listDir resolves a path only for the read a "list" event will name; the
// rest of a scan costs an fstat and a statx each.
func (r *Runner) listDir(eventFD, pid int, byDataset map[string][]hostMount) {
	mnt, _ := mountOf(eventFD)
	key := listingKey{pid: pid, mount: mnt.key}
	var path string
	if r.listings.needsPath(key) {
		var err error
		if path, err = r.eventPath(eventFD, pid, byDataset); err != nil {
			return
		}
	}
	now := time.Now()
	first, ok := r.listings.add(key, path, now, func() events.Event {
		return r.attributedEvent(pid, path, "list", now)
	})
	if ok {
		r.buf.Add(first)
	}
}

// hostPath places raw in the host's namespace (#454). The mount id comes from
// the event fd, so a mount already seen still resolves after its writer exits.
func (r *Runner) hostPath(eventFD, pid int, raw string, byDataset map[string][]hostMount) string {
	if len(byDataset) == 0 {
		return raw
	}
	mnt, ok := mountOf(eventFD)
	if !ok {
		return raw
	}
	path, ok := r.hostPaths.translate(pid, mnt, raw, byDataset, r.watchedFSType)
	if !ok {
		r.log.Debug("event path not placed on the host", "path", raw, "pid", pid, "mnt_id", mnt.key.id)
	}
	return path
}

// mountOf must run before fd is closed: the legacy id is read from it lazily.
func mountOf(fd int) (eventMount, bool) {
	legacy := func() (uint64, bool) { return statxMountID(fd, unix.STATX_MNT_ID) }
	if id, ok := statxMountID(fd, unix.STATX_MNT_ID_UNIQUE); ok {
		return eventMount{key: mountKey{id: id, unique: true}, legacy: legacy}, true
	}
	id, ok := legacy()
	if !ok {
		return eventMount{}, false
	}
	return eventMount{key: mountKey{id: id}, legacy: func() (uint64, bool) { return id, true }}, true
}

func statxMountID(fd, mask int) (uint64, bool) {
	var stx unix.Statx_t
	if err := unix.Statx(fd, "", unix.AT_EMPTY_PATH, mask, &stx); err != nil || stx.Mask&uint32(mask) == 0 {
		return 0, false
	}
	return stx.Mnt_id, true
}

// isRepeat coalesces consecutive duplicates before attribution: sequential
// reads of one file emit a FAN_ACCESS event per read() syscall, which would
// flood the buffer and hammer /proc during streaming. One event per
// (pid, path, op) per second keeps the attribution value at a fraction of the
// volume.
func (r *Runner) isRepeat(pid int, path, op string, now time.Time) bool {
	const coalesceWindow = time.Second

	if pid == r.lastPID && path == r.lastPath && op == r.lastOp && now.Sub(r.lastAt) < coalesceWindow {
		return true
	}
	r.lastPID, r.lastPath, r.lastOp, r.lastAt = pid, path, op, now
	return false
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
