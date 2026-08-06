//go:build !linux

package capture

import (
	"context"
	"errors"
)

// Supported always reports failure off Linux — fanotify is a Linux syscall.
func Supported() error {
	return errors.New("fanotify is not available on this platform")
}

// Run on non-Linux platforms just blocks until context cancellation.
// The probe is designed to run on Linux only; this stub keeps compilation green on macOS.
func (r *Runner) Run(ctx context.Context) error {
	r.log.Warn("fanotify not available on this platform")
	<-ctx.Done()
	return nil
}
