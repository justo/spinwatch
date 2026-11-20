//go:build !unix

package server

import "net"

func listenPrivate(socketPath string) (net.Listener, error) {
	return net.Listen("unix", socketPath)
}
