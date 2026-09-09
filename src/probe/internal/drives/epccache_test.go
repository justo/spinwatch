package drives

import (
	"errors"
	"testing"
)

func TestEPCCache_ReadsOnlyWhenSpinning(t *testing.T) {
	c := NewEPCCache()
	calls := 0
	read := func(device string) (EPCTimers, error) {
		calls++
		ms := int64(1800000)
		return EPCTimers{StandbyZMs: &ms, EPCEnabled: true}, nil
	}

	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "STANDBY", read); ok {
		t.Error("expected no timers for a drive in STANDBY")
	}
	if calls != 0 {
		t.Errorf("read must not be attempted for a sleeping drive, got %d calls", calls)
	}

	timers, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", read)
	if !ok {
		t.Fatal("expected timers for an ACTIVE drive")
	}
	if timers.StandbyZMs == nil || *timers.StandbyZMs != 1800000 {
		t.Errorf("StandbyZMs = %v, want 1800000", timers.StandbyZMs)
	}
	if calls != 1 {
		t.Errorf("expected exactly one read, got %d", calls)
	}
}

func TestEPCCache_CachesSuccessBySerial(t *testing.T) {
	c := NewEPCCache()
	calls := 0
	read := func(device string) (EPCTimers, error) {
		calls++
		return EPCTimers{EPCEnabled: true}, nil
	}

	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", read)
	c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", read)
	c.TimersFor("/dev/sda", "SERIAL1", "STANDBY", read) // still served from cache

	if calls != 1 {
		t.Errorf("expected exactly one read across repeated calls, got %d", calls)
	}
}

func TestEPCCache_FailedReadIsNotCached(t *testing.T) {
	c := NewEPCCache()
	calls := 0
	read := func(device string) (EPCTimers, error) {
		calls++
		return EPCTimers{}, errors.New("openSeaChest_PowerControl not found")
	}

	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", read); ok {
		t.Error("expected no timers on a failed read")
	}
	if _, ok := c.TimersFor("/dev/sda", "SERIAL1", "ACTIVE", read); ok {
		t.Error("expected no timers on a second failed read")
	}
	if calls != 2 {
		t.Errorf("a failed read must not be cached — expected retry, got %d calls", calls)
	}
}

func TestEPCCache_NoSerialNeverReads(t *testing.T) {
	c := NewEPCCache()
	calls := 0
	read := func(device string) (EPCTimers, error) {
		calls++
		return EPCTimers{}, nil
	}
	if _, ok := c.TimersFor("/dev/sda", "", "ACTIVE", read); ok {
		t.Error("expected no timers with an empty serial")
	}
	if calls != 0 {
		t.Error("must not attempt a read with no serial to cache against")
	}
}
