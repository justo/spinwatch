package hostcmd

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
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

// A child in D state ignores SIGKILL and Wait blocks until the kernel lets go,
// so the timeout has to bound our wait without the process ever returning.
func TestBoundedRun_GivesUpOnAProcessThatCannotBeReaped(t *testing.T) {
	prev := abandonAfter
	abandonAfter = 100 * time.Millisecond
	t.Cleanup(func() { abandonAfter = prev })

	stuck := make(chan struct{})
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()

	start := time.Now()
	_, err := boundedRun(ctx, func() ([]byte, error) { <-stuck; return nil, nil })
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Errorf("took %v: the wait was not bounded", elapsed)
	}
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("err = %v, want it to wrap the deadline", err)
	}
	got := classifyRunErr(ctx, "zpool", err, nil)
	if !errors.Is(got, ErrHostTimeout) {
		t.Errorf("classified as %v, want ErrHostTimeout", got)
	}
	abandoned, ok := errors.AsType[*AbandonedError](got)
	if !ok {
		t.Fatalf("classified as %v, want it to carry the AbandonedError", got)
	}
	select {
	case <-abandoned.Reaped:
		t.Fatal("Reaped closed while the child is still stuck")
	default:
	}
	stuck <- struct{}{}
	select {
	case <-abandoned.Reaped:
	case <-time.After(time.Second):
		t.Fatal("Reaped never closed after the child returned")
	}
}

func TestBoundedRun_ReturnsTheRunsOwnAnswer(t *testing.T) {
	out, err := boundedRun(context.Background(), func() ([]byte, error) { return []byte("ok"), nil })
	if err != nil || string(out) != "ok" {
		t.Errorf("boundedRun = %q, %v", out, err)
	}
}
