package drives

import (
	"errors"
	"testing"
	"time"
)

func newTestATA(reply PassThroughFn, smartctl *fakeInventory) *ATA {
	return NewATA(ATAConfig{
		PassThrough: reply,
		Inventory:   smartctl.read,
		Wait:        time.Second,
		Spawn:       func(f func()) { f() },
	})
}

func replyWith(status byte, count byte) PassThroughFn {
	return func(string) (SGIOResult, error) {
		sense := descriptorSense(status)
		sense[13] = count
		return SGIOResult{Status: scsiCheckCondition, Sense: sense}, nil
	}
}

func TestATA_OpensTheWholeDiskByKernelName(t *testing.T) {
	var opened []string
	ata := newTestATA(func(device string) (SGIOResult, error) {
		opened = append(opened, device)
		return goodReply(device)
	}, &fakeInventory{info: acme})
	if _, err := ata.Read("/dev/disk/by-id/ata-ACME_SERIAL123", "sdc", ""); err != nil {
		t.Fatal(err)
	}
	if len(opened) != 1 || opened[0] != "/dev/sdc" {
		t.Errorf("opened %v, want /dev/sdc", opened)
	}
}

func TestATA_IdentityFollowsThePowerState(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	for count, wantRead := range map[byte]bool{0xff: true, 0x81: false, 0x83: false, 0x00: false, 0x42: false} {
		ata := newTestATA(replyWith(0x50, count), smartctl)
		before := smartctl.count()
		got, err := ata.Read("/dev/sda", "sda", "SERIAL123")
		if err != nil {
			t.Fatal(err)
		}
		if read := smartctl.count() > before; read != wantRead {
			t.Errorf("0x%02x (%s): identity read = %v, want %v", count, got.State, read, wantRead)
		}
		if (got.Identity.Serial == "SERIAL123") != wantRead {
			t.Errorf("0x%02x: identity = %+v", count, got.Identity)
		}
	}
}

func TestATA_UnreadableSendsNoIdentify(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	ata := newTestATA(func(string) (SGIOResult, error) { return SGIOResult{}, ErrPassThroughDenied }, smartctl)
	got, err := ata.Read("/dev/sda", "sda", "")
	if err != nil || got.State != Unreadable || got.Registers != nil || !errors.Is(got.Err, ErrPassThroughDenied) {
		t.Errorf("Read = %+v, %v", got, err)
	}
	if n := smartctl.count(); n != 0 {
		t.Errorf("identity read %d times for an UNREADABLE drive, want 0", n)
	}
}

func TestATA_InvalidKernelNameIsAnError(t *testing.T) {
	ata := newTestATA(goodReply, &fakeInventory{})
	if _, err := ata.Read("/dev/sda", "../sda", ""); err == nil {
		t.Error("want an error for an invalid path")
	}
}

func TestATA_RetainEvictsIdentity(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	ata := newTestATA(goodReply, smartctl)
	ata.Read("/dev/sda", "sda", "")
	ata.Retain(nil)
	ata.Read("/dev/sda", "sda", "")
	if n := smartctl.count(); n != 2 {
		t.Errorf("reads = %d, want an evicted device read again as new", n)
	}
}

func TestNewATA_DefaultsAreProduction(t *testing.T) {
	ata := NewATA(ATAConfig{})
	if ata.power.wait != DefaultPowerModeWait || ata.power.passThrough == nil || ata.identity.read == nil || ata.identity.spawn == nil {
		t.Errorf("defaults not applied: %+v %+v", ata.power, ata.identity)
	}
}

// The production spawn runs the identity read in the background, once.
func TestNewATA_DefaultSpawnReadsInTheBackground(t *testing.T) {
	smartctl := &fakeInventory{info: acme}
	ata := NewATA(ATAConfig{PassThrough: goodReply, Inventory: smartctl.read})
	deadline := time.Now().Add(time.Second)
	for {
		got, err := ata.Read("/dev/sda", "sda", "")
		if err != nil {
			t.Fatal(err)
		}
		if got.Identity.Serial == "SERIAL123" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("identity never arrived")
		}
		time.Sleep(time.Millisecond)
	}
	if n := smartctl.count(); n != 1 {
		t.Errorf("reads = %d, want 1", n)
	}
}
