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

// mountSettle is how quiet the mount table must go before a change is
// reported. Importing a pool mounts every dataset in a burst; without this,
// each of ~150 mounts would cost its own `zfs mount -j`.
const mountSettle = 500 * time.Millisecond

// watchMountinfo signals the returned channel once a burst of fsType mount
// changes has settled. interval is the longest it can take to notice one. The channel has capacity 1 and is sent to without
// blocking, so a slow consumer collapses pending changes into one.
//
// Returns nil if /proc/self/mountinfo cannot be opened — a nil channel blocks
// forever in a select, which degrades to startup-only discovery rather than
// spinning.
func watchMountinfo(ctx context.Context, interval time.Duration, fsType string, log *slog.Logger) <-chan struct{} {
	f, err := os.Open(mountinfoPath)
	if err != nil {
		log.Warn("mount watch unavailable — watch paths will only be discovered at startup", "err", err)
		return nil
	}

	// Baselined here rather than in the goroutine: a mount landing between this
	// call and the goroutine being scheduled would otherwise be baked into the
	// baseline and never reported. Everything after this line is detected.
	buf := make([]byte, 32*1024)
	digest := mountinfoDigest(f, buf, fsType)

	ch := make(chan struct{}, 1)
	go func() {
		defer f.Close()
		// POLLPRI on mountinfo is documented to fire on every mount-table
		// change, but on 6.x it did not reliably wake this poller under test —
		// a change could surface only at the next poll scan, or not at all. So
		// treat it as a latency shortcut and let the digest decide. Re-reading
		// each pass also re-arms poll() on kernels that report the change as
		// pending state rather than an edge.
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

// mountinfoDigest hashes the fsType lines of the mount table, ignoring every
// other filesystem. Mounting or unmounting a dataset changes it; so does a
// bind mount of one, which costs a discovery pass and diffs to nothing.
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

// isFSType reports whether a mountinfo line mounts the given filesystem type.
// The type is the first field after the " - " separator, which is the one
// place a space can appear unescaped:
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
