//go:build !linux

package capture

import (
	"context"
	"errors"
)

func Supported() error {
	return errors.New("fanotify is not available on this platform")
}

// Run blocks until cancellation. The probe only runs on Linux; this stub keeps
// the build green on macOS.
func (r *Runner) Run(ctx context.Context) error {
	r.log.Warn("fanotify not available on this platform")
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-r.resync:
			r.syncMountTable()
		}
	}
}
