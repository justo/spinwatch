package hostcmd

import (
	"context"
	"fmt"
	"sync"
	"time"
)

var zpoolStatusRuns = zpoolStatusRunner{running: make(map[string]struct{})}

const zpoolReapGrace = waitDelay + time.Second

type zpoolStatusRunner struct {
	mu      sync.Mutex
	running map[string]struct{}
}

func (r *zpoolStatusRunner) read(pool string, run func(context.Context) ([]byte, error)) ([]byte, error) {
	r.mu.Lock()
	if _, running := r.running[pool]; running {
		r.mu.Unlock()
		return nil, fmt.Errorf("%w: the previous zpool status for %q is still running", ErrHostTimeout, pool)
	}
	r.running[pool] = struct{}{}
	r.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), timeoutZpool)
	defer cancel()
	type result struct {
		out []byte
		err error
	}
	done := make(chan result, 1)
	go func() {
		// Only the waiter releases the slot, even if SIGKILL could not reap the child.
		out, err := run(ctx)
		if deadlineErr := ctx.Err(); deadlineErr != nil {
			out, err = nil, fmt.Errorf("%w: zpool status for %q: %w", ErrHostTimeout, pool, deadlineErr)
		} else {
			err = classifyHostErr("zpool", err, out)
		}
		r.mu.Lock()
		delete(r.running, pool)
		r.mu.Unlock()
		done <- result{out, err}
	}()
	select {
	case res := <-done:
		return res.out, res.err
	case <-ctx.Done():
	}
	select {
	case res := <-done:
		return res.out, res.err
	case <-time.After(zpoolReapGrace):
		return nil, fmt.Errorf("%w: zpool status for %q has not exited after %v: %w", ErrHostTimeout, pool, zpoolReapGrace, ctx.Err())
	}
}
