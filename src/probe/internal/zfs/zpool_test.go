package zfs

import (
	"errors"
	"testing"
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
