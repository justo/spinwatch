package server

import (
	"net"
	"os"
	"path/filepath"
)

// listenPrivate binds inside a fresh 0700 directory, chmods, then renames into
// place, so the socket is never reachable before it is 0600 (#528). A umask
// would do it in one call but is process-wide, and the logger writes concurrently.
func listenPrivate(socketPath string) (net.Listener, error) {
	dir, err := os.MkdirTemp(filepath.Dir(socketPath), ".probe-sock-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	staged := filepath.Join(dir, "s")
	listener, err := net.Listen("unix", staged)
	if err != nil {
		return nil, err
	}
	listener.(*net.UnixListener).SetUnlinkOnClose(false)
	if err := os.Chmod(staged, 0o600); err != nil {
		listener.Close()
		return nil, err
	}
	if err := os.Rename(staged, socketPath); err != nil {
		listener.Close()
		return nil, err
	}
	return listener, nil
}
