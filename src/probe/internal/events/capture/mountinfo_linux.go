//go:build linux

package capture

import (
	"bufio"
	"bytes"
	"context"
	"hash/fnv"
	"io"
	"log/slog"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// mountinfoPath is the kernel's view of this process's mount table.
const mountinfoPath = "/proc/self/mountinfo"

// mountSettle keeps a pool import's ~150 mounts to one `zfs mount -j`.
const mountSettle = 500 * time.Millisecond

// watchMountinfo signals the returned channel once a burst of fsType mount
// changes has settled, within interval of the change. Capacity 1 and a
// non-blocking send, so a slow consumer collapses a burst into one signal.
// Returns nil — which blocks forever in a select, leaving discovery to
// startup — if mountinfo cannot be opened.
func watchMountinfo(ctx context.Context, interval time.Duration, fsType string, log *slog.Logger) <-chan struct{} {
	f, err := os.Open(mountinfoPath)
	if err != nil {
		log.Warn("mount watch unavailable — watch paths will only be discovered at startup", "err", err)
		return nil
	}

	// Baseline here, not in the goroutine: a mount landing before it is
	// scheduled would otherwise be baked in and never reported.
	buf := make([]byte, 32*1024)
	digest := mountinfoDigest(f, buf, fsType)

	ch := make(chan struct{}, 1)
	go func() {
		defer f.Close()
		// POLLPRI is only a latency shortcut: on 6.x it missed changes under
		// test, so the digest decides. Re-reading each pass also re-arms poll()
		// on kernels reporting a change as state rather than an edge.
		fds := []unix.PollFd{{Fd: int32(f.Fd()), Events: unix.POLLPRI}}

		pending := false
		var lastChange time.Time

		for ctx.Err() == nil {
			timeout := int(interval.Milliseconds())
			if pending {
				timeout = int(mountSettle.Milliseconds()) / 4
			}
			if _, err := unix.Poll(fds, timeout); err != nil {
				if err == unix.EINTR {
					continue
				}
				log.Warn("mount watch stopped", "err", err)
				return
			}

			if sum := mountinfoDigest(f, buf, fsType); sum != digest {
				digest = sum
				pending = true
				lastChange = time.Now()
				continue
			}
			if pending && time.Since(lastChange) >= mountSettle {
				pending = false
				select {
				case ch <- struct{}{}:
				default:
				}
			}
		}
	}()
	return ch
}

// mountinfoDigest hashes only the fsType lines: nothing else can move a watch
// path, so host churn (overlays, NFS) must stay off the discovery path.
func mountinfoDigest(f *os.File, buf []byte, fsType string) uint64 {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return 0
	}
	h := fnv.New64a()
	lines := bufio.NewScanner(f)
	lines.Buffer(buf, len(buf))
	for lines.Scan() {
		if isFSType(lines.Bytes(), fsType) {
			h.Write(lines.Bytes())
		}
	}
	if err := lines.Err(); err != nil {
		return 0
	}
	return h.Sum64()
}

// isFSType reports whether a mountinfo line mounts fsType — the first field
// after " - ", the only unescaped space in the format:
//
//	36 25 0:32 / /mnt/tank rw,relatime shared:1 - zfs tank rw,xattr,posixacl
func isFSType(line []byte, fsType string) bool {
	i := bytes.Index(line, []byte(" - "))
	if i < 0 {
		return false
	}
	rest := line[i+3:]
	if !bytes.HasPrefix(rest, []byte(fsType)) {
		return false
	}
	return len(rest) == len(fsType) || rest[len(fsType)] == ' '
}
