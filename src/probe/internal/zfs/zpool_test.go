package zfs

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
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

func TestStatusReader_ConcurrentCallersShareReadAfterOneTimesOut(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reader := NewStatusReader()
		stuck := make(chan struct{})
		release := sync.OnceFunc(func() { close(stuck) })
		defer release()
		calls := 0
		reader.fetch = func(pool string) (string, error) {
			if pool == "tank" {
				calls++
				<-stuck
			}
			return tankOnline, nil
		}

		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		timedOut := make(chan error, 1)
		go func() {
			_, err := reader.PoolStatusContext(ctx, "tank")
			timedOut <- err
		}()
		synctest.Wait()
		other := make(chan error, 1)
		go func() {
			_, err := reader.PoolStatus("tank")
			other <- err
		}()
		synctest.Wait()
		if err := <-timedOut; !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("first caller got %v, want deadline exceeded", err)
		}
		if status, err := reader.PoolStatusContext(t.Context(), "pool2"); err != nil || status.Health != "ONLINE" {
			t.Fatalf("peer status = %+v, %v", status, err)
		}
		if _, _, ok := reader.Cached("tank"); ok {
			t.Fatal("unfinished read was cached")
		}
		release()
		if err := <-other; err != nil {
			t.Fatalf("second caller got %v", err)
		}
		if status, _, ok := reader.Cached("tank"); !ok || status.Health != "ONLINE" {
			t.Fatalf("cached status = %+v, %t", status, ok)
		}
		if calls != 1 {
			t.Fatalf("tank read %d times, want 1", calls)
		}
	})
}

func TestStatusReader_RefreshWaitsForAReadStartedAfterTheStateChange(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reader := NewStatusReader()
		older := make(chan struct{})
		release := sync.OnceFunc(func() { close(older) })
		defer release()
		degraded := strings.Replace(tankOnline, "state: ONLINE", "state: DEGRADED", 1)
		calls := 0
		reader.fetch = func(string) (string, error) {
			calls++
			if calls == 1 {
				<-older
				return tankOnline, nil
			}
			return degraded, nil
		}
		loading := make(chan error, 1)
		go func() {
			_, err := reader.PoolStatus("tank")
			loading <- err
		}()
		synctest.Wait()
		time.Sleep(time.Nanosecond)
		refreshed := make(chan bool, 2)
		for range 2 {
			go func() {
				out, err := reader.refresh("tank")
				refreshed <- err == nil && out == degraded
			}()
		}
		synctest.Wait()
		if calls != 1 {
			t.Fatalf("tank read %d times before the first completed, want 1", calls)
		}
		release()
		if err := <-loading; err != nil {
			t.Fatal(err)
		}
		for range 2 {
			if !<-refreshed {
				t.Fatal("refresh did not see the new state")
			}
		}
		if calls != 2 {
			t.Fatalf("tank read %d times, want 2", calls)
		}
	})
}

func TestStatusReader_SamplerRecordsHealthyPoolWhilePeerReadIsStuck(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		reader := NewStatusReader()
		stuck := make(chan struct{})
		defer close(stuck)
		reader.fetch = func(pool string) (string, error) {
			if pool == "tank" {
				<-stuck
				return "", errors.New("zpool status failed")
			}
			return "  scan: scrub in progress since ...", nil
		}
		store := NewActivityStore(10)
		sensor := NewSensor(store, reader, func() []string { return []string{"tank", "pool2"} },
			slog.New(slog.NewTextHandler(io.Discard, nil)))
		start := time.Now()
		go sensor.sample()
		synctest.Wait()
		if got := store.Query("", start, time.Now()); len(got) != 1 || got[0].Pool != "pool2" || got[0].Kind != Scrub {
			t.Fatalf("activity before tank returned = %+v, want pool2 scrub", got)
		}
	})
}
