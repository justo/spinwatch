//go:build linux

package capture

import (
	"context"
	"fmt"
	"hash/fnv"
	"io"
	"log/slog"
	"os"
	"slices"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
	"time"

	"golang.org/x/sys/unix"
)

// mountSettle keeps a pool import's ~150 mounts to one rediscovery.
const mountSettle = 500 * time.Millisecond

// watchMountinfo signals the returned channel once a burst of relevant mount
// changes has settled, within interval of the change. Capacity 1 and a
// non-blocking send, so a slow consumer collapses a burst into one signal.
// Returns nil — which blocks forever in a select, leaving discovery to
// startup — if mountinfo cannot be opened.
func watchMountinfo(ctx context.Context, mountinfoPath string, interval time.Duration, fsType string, log *slog.Logger) <-chan struct{} {
	mountinfo, err := os.Open(mountinfoPath)
	if err != nil {
		log.Warn("mount watch unavailable — watch paths will only be discovered at startup", "err", err)
		return nil
	}

	// Baseline here, not in the goroutine: a mount landing before it is
	// scheduled would otherwise be baked in and never reported.
	digest := mountinfoDigest(mountinfo, fsType)

	changed := make(chan struct{}, 1)
	go func() {
		defer mountinfo.Close()
		// POLLPRI is only a latency shortcut: on 6.x it missed changes under
		// test, so the digest decides. Re-reading each pass also re-arms poll()
		// on kernels reporting a change as state rather than an edge.
		pollFds := []unix.PollFd{{Fd: int32(mountinfo.Fd()), Events: unix.POLLPRI}}

		pending := false
		var lastChange time.Time

		for ctx.Err() == nil {
			timeout := int(interval.Milliseconds())
			if pending {
				timeout = int(mountSettle.Milliseconds()) / 4
			}
			if _, err := unix.Poll(pollFds, timeout); err != nil {
				if err == unix.EINTR {
					continue
				}
				log.Warn("mount watch stopped", "err", err)
				return
			}

			if current := mountinfoDigest(mountinfo, fsType); current != digest {
				digest = current
				pending = true
				lastChange = time.Now()
				continue
			}
			if pending && time.Since(lastChange) >= mountSettle {
				pending = false
				select {
				case changed <- struct{}{}:
				default:
				}
			}
		}
	}()
	return changed
}

// mountinfoDigest tracks watched filesystems and mounts at or below them.
// Other filesystem types can hide a translated host path, but unrelated host
// churn (such as container overlays elsewhere) stays off the discovery path.
func mountinfoDigest(mountinfo *os.File, fsType string) uint64 {
	if _, err := mountinfo.Seek(0, io.SeekStart); err != nil {
		return 0
	}
	mounts, err := mounttable.Parse(mountinfo)
	if err != nil {
		return 0
	}
	var roots []string
	for _, m := range mounts {
		if m.FSType == fsType {
			roots = append(roots, m.Mountpoint)
		}
	}
	digest := fnv.New64a()
	for _, m := range mounts {
		if slices.ContainsFunc(roots, func(root string) bool { return under(m.Mountpoint, root) }) {
			fmt.Fprintf(digest, "%d %d %q %q %q %q\n", m.ID, m.Parent, m.Root, m.Mountpoint, m.FSType, m.Source)
		}
	}
	return digest.Sum64()
}
