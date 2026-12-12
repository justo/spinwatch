package hostcmd

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// fakeBinary puts an executable shell script named `name` first on PATH for the
// duration of the test.
func fakeBinary(t *testing.T, name, scriptBody string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\n"+scriptBody), 0o755); err != nil {
		t.Fatalf("write fake binary: %v", err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
}

// shortTimeout temporarily shrinks a time limit so a hang is testable in ms.
func shortTimeout(t *testing.T, target *time.Duration) {
	t.Helper()
	prev := *target
	*target = 150 * time.Millisecond
	t.Cleanup(func() { *target = prev })
}

// A drive retrying in the kernel blocks smartctl indefinitely. Before #212 that
// hung GET /drives, which stalled the whole poll tick and eventually raised
// drive_vanished for every drive in the pool. The time limit must turn it into one
// bounded, attributable failure instead.
func TestSmartctlInfo_HangingDeviceTimesOut(t *testing.T) {
	fakeBinary(t, "smartctl", `sleep 10`)
	shortTimeout(t, &timeoutSmartctl)

	start := time.Now()
	_, _, err := SmartctlInfo("/dev/fake")
	elapsed := time.Since(start)

	if !errors.Is(err, ErrHostTimeout) {
		t.Fatalf("SmartctlInfo() err = %v, want ErrHostTimeout", err)
	}
	if elapsed > 3*time.Second {
		t.Errorf("took %v — the time limit did not bound the call", elapsed)
	}
}

// A timeout must not be reported as an exit status. smartctl encodes drive
// state in its exit code, so folding a killed process into that channel would
// let a non-responsive drive read as a power state (STANDBY) instead of a failure.
func TestSmartctlInfo_TimeoutIsNotAnExitCode(t *testing.T) {
	fakeBinary(t, "smartctl", `sleep 10`)
	shortTimeout(t, &timeoutSmartctl)

	_, exitCode, err := SmartctlInfo("/dev/fake")
	if err == nil {
		t.Fatal("expected an error on timeout")
	}
	if exitCode != 0 {
		t.Errorf("exitCode = %d, want 0 — a killed process has no meaningful exit status", exitCode)
	}
}

// Host commands route through nsenter, so a hang there is classified the same
// way. ZpoolStatus is the one on the per-tick path via GET /pools.
func TestZpoolStatus_HangingHostCommandTimesOut(t *testing.T) {
	fakeBinary(t, "nsenter", `sleep 10`)
	shortTimeout(t, &timeoutZpool)

	start := time.Now()
	_, err := ZpoolStatus("tank")
	elapsed := time.Since(start)

	if !errors.Is(err, ErrHostTimeout) {
		t.Fatalf("ZpoolStatus() err = %v, want ErrHostTimeout", err)
	}
	if elapsed > 3*time.Second {
		t.Errorf("took %v — the time limit did not bound the call", elapsed)
	}
}

// A timeout is a distinct condition from the deployment faults: it must not be
// mistaken for a missing binary or a namespace problem, which have entirely
// different remediations.
func TestTimeoutIsDistinctFromDeploymentFaults(t *testing.T) {
	fakeBinary(t, "nsenter", `sleep 10`)
	shortTimeout(t, &timeoutZpool)

	_, err := ZpoolStatus("tank")
	if errors.Is(err, ErrHostBinaryNotFound) {
		t.Error("timeout misclassified as ErrHostBinaryNotFound")
	}
	if errors.Is(err, ErrHostNamespace) {
		t.Error("timeout misclassified as ErrHostNamespace")
	}
}

func TestZpoolStatus_HoldsOnlyTheUnreapedPoolsSlot(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		runner := zpoolStatusRunner{running: make(map[string]struct{})}
		stuck := make(chan struct{})
		reap := sync.OnceFunc(func() { close(stuck) })
		defer reap()
		start := time.Now()
		out, err := runner.read("tank", func(context.Context) ([]byte, error) {
			<-stuck
			return []byte("late output"), nil
		})
		if out != nil || !errors.Is(err, ErrHostTimeout) || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("stuck read = %q, %v, want a host timeout", out, err)
		}
		if elapsed := time.Since(start); elapsed != timeoutZpool+zpoolReapGrace {
			t.Fatalf("stuck read took %v", elapsed)
		}
		if _, err := runner.read("tank", func(context.Context) ([]byte, error) {
			t.Error("another status started before the original child was reaped")
			return nil, nil
		}); !errors.Is(err, ErrHostTimeout) {
			t.Fatalf("retry before reap = %v, want a host timeout", err)
		}
		readable := func(context.Context) ([]byte, error) { return []byte("new output"), nil }
		if out, err := runner.read("pool2", readable); string(out) != "new output" || err != nil {
			t.Fatalf("peer read = %q, %v", out, err)
		}
		reap()
		synctest.Wait()
		if out, err := runner.read("tank", readable); string(out) != "new output" || err != nil {
			t.Fatalf("retry after reap = %q, %v", out, err)
		}
	})
}

func TestZpoolStatus_DiscardsOutputThatArrivesAfterDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		runner := zpoolStatusRunner{running: make(map[string]struct{})}
		out, err := runner.read("tank", func(ctx context.Context) ([]byte, error) {
			<-ctx.Done()
			return []byte("late output"), nil
		})
		if out != nil || !errors.Is(err, ErrHostTimeout) {
			t.Fatalf("late read = %q, %v, want a host timeout", out, err)
		}
	})
}
