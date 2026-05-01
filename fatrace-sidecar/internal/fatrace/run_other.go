//go:build !linux

package fatrace

import "context"

// Run on non-Linux platforms just blocks until context cancellation.
// The sidecar is designed to run on Linux only; this stub keeps tests green.
func (r *Runner) Run(ctx context.Context) error {
	r.log.Warn("fanotify not available on this platform")
	<-ctx.Done()
	return nil
}
