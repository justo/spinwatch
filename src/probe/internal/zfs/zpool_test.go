package zfs

import (
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

const tankOnline = "  pool: tank\n state: ONLINE\nconfig:\n\n\tNAME        STATE     READ WRITE CKSUM\n\ttank        ONLINE       0     0     0\n"

func newTestStatusReader() (*StatusReader, *int, *time.Time, *error) {
	calls := 0
	now := time.Date(2026, 10, 18, 12, 0, 0, 0, time.UTC)
	var failWith error
	reader := NewStatusReader()
	reader.now = func() time.Time { return now }
	reader.fetch = func(string) (string, error) {
		calls++
		return tankOnline, failWith
	}
	return reader, &calls, &now, &failWith
}

func TestStatusReader_PoolsReusesTheSamplersRead(t *testing.T) {
	reader, calls, now, _ := newTestStatusReader()
	if _, err := reader.refresh("tank"); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(defaultPollInterval)
	if status, err := reader.PoolStatus("tank"); err != nil || status.Health != "ONLINE" {
		t.Fatalf("PoolStatus = %+v, %v", status, err)
	}
	if *calls != 1 {
		t.Fatalf("zpool status ran %d times, want 1", *calls)
	}
}

func TestStatusReader_ReadsItselfWhenTheSamplerHasStopped(t *testing.T) {
	reader, calls, now, _ := newTestStatusReader()
	if _, err := reader.PoolStatus("tank"); err != nil {
		t.Fatal(err)
	}
	*now = now.Add(reader.maxAge + time.Second)
	if _, err := reader.PoolStatus("tank"); err != nil {
		t.Fatal(err)
	}
	if *calls != 2 {
		t.Fatalf("zpool status ran %d times, want 2", *calls)
	}
}

func TestStatusReader_AFailedRefreshIsNotPaperedOver(t *testing.T) {
	reader, _, _, failWith := newTestStatusReader()
	if _, err := reader.refresh("tank"); err != nil {
		t.Fatal(err)
	}
	*failWith = errors.New("zpool died")
	if _, err := reader.refresh("tank"); err == nil {
		t.Fatal("refresh should fail")
	}
	if _, err := reader.PoolStatus("tank"); err == nil {
		t.Fatal("PoolStatus served the last good read after a failure")
	}
}

func TestStatusReader_ConcurrentReadersShareOneInFlightRead(t *testing.T) {
	reader := NewStatusReader()
	release := make(chan struct{})
	var calls atomic.Int32
	reader.fetch = func(string) (string, error) {
		calls.Add(1)
		<-release
		return tankOnline, nil
	}

	var wg sync.WaitGroup
	for range 5 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := reader.PoolStatus("tank"); err != nil {
				t.Error(err)
			}
		}()
	}
	waitFor(t, func() bool { return calls.Load() == 1 })
	time.Sleep(50 * time.Millisecond)
	close(release)
	wg.Wait()
	if got := calls.Load(); got != 1 {
		t.Errorf("zpool status ran %d times for 5 concurrent readers, want 1", got)
	}
}

// A statechange kick must see the new state, so it never settles for a read
// that was already running when it asked.
func TestStatusReader_RefreshDoesNotJoinAnOlderRead(t *testing.T) {
	reader := NewStatusReader()
	first, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	reader.fetch = func(string) (string, error) {
		if calls.Add(1) == 1 {
			close(first)
			<-release
		}
		return tankOnline, nil
	}
	go reader.PoolStatus("tank") //nolint:errcheck
	<-first

	done := make(chan struct{})
	go func() {
		reader.refresh("tank") //nolint:errcheck
		close(done)
	}()
	time.Sleep(20 * time.Millisecond)
	close(release)
	<-done
	if got := calls.Load(); got != 2 {
		t.Errorf("zpool status ran %d times, want 2: the kick reused a read older than itself", got)
	}
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestStatusReader_AnAbandonedReadHoldsThePoolUntilReaped(t *testing.T) {
	reader := NewStatusReader()
	reaped := make(chan struct{})
	var calls atomic.Int32
	reader.fetch = func(string) (string, error) {
		if calls.Add(1) == 1 {
			return "", fmt.Errorf("%w: %w", hostcmd.ErrHostTimeout, &hostcmd.AbandonedError{Reaped: reaped})
		}
		return tankOnline, nil
	}

	if _, err := reader.refresh("tank"); !errors.Is(err, hostcmd.ErrHostTimeout) {
		t.Fatalf("first read err = %v, want ErrHostTimeout", err)
	}
	if _, err := reader.PoolStatus("tank"); !errors.Is(err, hostcmd.ErrHostTimeout) {
		t.Fatalf("read while stuck err = %v, want ErrHostTimeout", err)
	}
	if n := calls.Load(); n != 1 {
		t.Fatalf("zpool status started %d times while the first was unreaped, want 1", n)
	}

	close(reaped)
	deadline := time.Now().Add(time.Second)
	for {
		if _, err := reader.PoolStatus("tank"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("pool still held after the child was reaped")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
