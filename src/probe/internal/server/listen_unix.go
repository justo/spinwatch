//go:build unix

package server

import (
	"net"
	"syscall"
)

// listenPrivate creates the socket already 0600, so there is no window between
// bind and chmod in which another user could connect (#528).
func listenPrivate(socketPath string) (net.Listener, error) {
	old := syscall.Umask(0o177)
	defer syscall.Umask(old)
	return net.Listen("unix", socketPath)
}
