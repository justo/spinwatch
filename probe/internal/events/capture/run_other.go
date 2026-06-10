//go:build !linux

package capture

import "context"

// Run on non-Linux platforms just blocks until context cancellation.
// The probe is designed to run on Linux only; this stub keeps compilation green on macOS.
func (r *Runner) Run(ctx context.Context) error {
	r.log.Warn("fanotify not available on this platform")
	r.setMountTable(r.discoverFn())
	<-ctx.Done()
	return nil
}
