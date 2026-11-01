package drives

import (
	"errors"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/test/hostsim"
)

func TestCheckPowerModeCDB_IsTheValidatedCommand(t *testing.T) {
	want := []byte{0x85, 0x06, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xe5, 0}
	if string(checkPowerModeCDB[:]) != string(want) {
		t.Errorf("CDB = % x, want % x (#407's sg_raw command)", checkPowerModeCDB, want)
	}
}

func TestPowerModeName_ACSTableWithSmartctlNames(t *testing.T) {
	for count, want := range map[byte]string{
		0xff: "ACTIVE or IDLE",
		0x80: "IDLE",
		0x81: "IDLE_A",
		0x82: "IDLE_B",
		0x83: "IDLE_C",
		0x00: "STANDBY",
		0x01: "STANDBY_Y",
		0x40: "ACTIVE_NV_DOWN",
		0x41: "ACTIVE_NV_UP",
	} {
		if got := PowerModeName(count); got != want {
			t.Errorf("PowerModeName(0x%02x) = %q, want %q", count, got, want)
		}
	}
}

func TestPowerModeName_UnlistedByteIsUnknownWithItsHex(t *testing.T) {
	for b := 0; b < 256; b++ {
		if _, listed := powerModeNames[byte(b)]; listed {
			continue
		}
		got := PowerModeName(byte(b))
		if !strings.HasPrefix(got, "UNKNOWN 0x") {
			t.Fatalf("PowerModeName(0x%02x) = %q, want UNKNOWN with its hex", b, got)
		}
		if isSpinning(got) {
			t.Errorf("%q counts as spinning; an unknown byte must never gate a drive command", got)
		}
	}
	if got := PowerModeName(0x42); got != "UNKNOWN 0x42" {
		t.Errorf("PowerModeName(0x42) = %q, want UNKNOWN 0x42", got)
	}
}

func checkCondition(t *testing.T, sgRaw string) SGIOResult {
	t.Helper()
	sense, err := hostsim.StatusReturnSense(sgRaw)
	if err != nil {
		t.Fatal(err)
	}
	return SGIOResult{Status: scsiCheckCondition, DriverStatus: driverSense, Sense: sense}
}

// sg_raw prints decoded fields, so these pin the register values a real drive
// returned; the sense bytes around them are built to SAT's layout.
func TestDecode_CapturedReplies(t *testing.T) {
	replies, err := hostsim.ParseStatusReturns(capture(t, "sgraw", "status-return-fields.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if len(replies) == 0 {
		t.Fatal("no captured replies")
	}
	// Bytes smartctl was not run against: ACS names, which smartctl's table shares.
	unpaired := map[byte]string{0xff: "ACTIVE or IDLE", 0x82: "IDLE_B", 0x83: "IDLE_C"}
	for _, reply := range replies {
		t.Run(reply.Drive+" "+reply.How, func(t *testing.T) {
			got := decodeReading(checkCondition(t, reply.Fields))
			if got.Registers == nil {
				t.Fatalf("decode failed: %v", got.Err)
			}
			want := unpaired[got.Registers.Count]
			if reply.Smartctl != "-" {
				value, name, _ := strings.Cut(reply.Smartctl, " ")
				if value != strconv.Itoa(int(got.Registers.Count)) {
					t.Errorf("count = %d, smartctl read ata_value %s", got.Registers.Count, value)
				}
				want = name
			}
			if got.State != want {
				t.Errorf("state = %q, want %q", got.State, want)
			}
		})
	}
}

func TestDecode_VerbatimCaptureKeepsRawRegisters(t *testing.T) {
	got := decodeReading(checkCondition(t, string(capture(t, "sgraw", "check-power-mode-seagate-idle-a.txt"))))
	want := ATAStatus{Count: 0x81, LBA: 0x82, Device: 0x40, Status: 0x50}
	if got.State != "IDLE_A" || got.Registers == nil || *got.Registers != want {
		t.Errorf("reading = %+v (%+v), want IDLE_A with %+v", got, got.Registers, want)
	}
}

func goodDescriptor() []byte {
	return []byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 14,
		0x09, 0x0c, 0, 0, 0, 0xff, 0, 0, 0, 0, 0, 0, 0x40, 0x50}
}

func TestParseStatusReturn_Refusals(t *testing.T) {
	withStatus := func(status byte) []byte {
		s := goodDescriptor()
		s[21] = status
		return s
	}
	for name, tc := range map[string]struct {
		res  SGIOResult
		want error
	}{
		"SATL ignored CK_COND": {SGIOResult{Status: 0x00}, errNoCheckCondition},
		"busy":                 {SGIOResult{Status: 0x08}, errNoCheckCondition},
		"host error":           {SGIOResult{Status: scsiCheckCondition, HostStatus: 0x01, Sense: goodDescriptor()}, errTransport},
		"no sense":             {SGIOResult{Status: scsiCheckCondition}, errNoStatusReturn},
		"not sense data":       {SGIOResult{Status: scsiCheckCondition, Sense: make([]byte, 22)}, errNoStatusReturn},
		"no descriptors": {SGIOResult{Status: scsiCheckCondition,
			Sense: []byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 0}}, errNoStatusReturn},
		"SCSI target refusing pass-through": {SGIOResult{Status: scsiCheckCondition,
			Sense: []byte{0x72, 0x05, 0x20, 0x00, 0, 0, 0, 0}}, errNoStatusReturn},
		"other descriptor only": {SGIOResult{Status: scsiCheckCondition,
			Sense: []byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 12, 0x00, 0x0a, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0}}, errNoStatusReturn},
		"truncated descriptor": {SGIOResult{Status: scsiCheckCondition, Sense: goodDescriptor()[:18]}, errNoStatusReturn},
		"short descriptor length": {SGIOResult{Status: scsiCheckCondition,
			Sense: []byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 12, 0x09, 0x0a, 0, 0, 0, 0xff, 0, 0, 0, 0, 0, 0}}, errNoStatusReturn},
		"ATA error": {SGIOResult{Status: scsiCheckCondition,
			Sense: func() []byte { s := withStatus(0x51); s[1] = 0x0b; return s }()}, errATAFailed},
		"BSY":                  {SGIOResult{Status: scsiCheckCondition, Sense: withStatus(0xd0)}, errATAFailed},
		"fixed format, no ATA": {SGIOResult{Status: scsiCheckCondition, Sense: []byte{0x70, 0, 0x05, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0x20, 0x00}}, errNoStatusReturn},
		"deferred unknown code": {SGIOResult{Status: scsiCheckCondition,
			Sense: []byte{0x7f, 0, 0, 0, 0, 0, 0, 0}}, errNoStatusReturn},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := parseStatusReturn(tc.res)
			if !errors.Is(err, tc.want) {
				t.Errorf("err = %v, want %v", err, tc.want)
			}
			if got := decodeReading(tc.res); got.State != Unreadable || got.Registers != nil {
				t.Errorf("reading = %+v, want UNREADABLE with no registers", got)
			}
		})
	}
}

// smartctl's workaround (scsiata.cpp): a good ATA status outranks a bogus sense key.
func TestParseStatusReturn_GoodStatusOutranksBogusSenseKey(t *testing.T) {
	sense := goodDescriptor()
	sense[1] = 0x0b
	regs, err := parseStatusReturn(SGIOResult{Status: scsiCheckCondition, Sense: sense})
	if err != nil || regs.Count != 0xff {
		t.Errorf("regs = %+v, err = %v, want 0xff", regs, err)
	}
}

func TestParseStatusReturn_FixedFormat(t *testing.T) {
	sense := []byte{0x70, 0, 0x01, 0x00, 0x50, 0x40, 0x81, 10, 0, 0x82, 0, 0, 0x00, 0x1d}
	regs, err := parseStatusReturn(SGIOResult{Status: scsiCheckCondition, Sense: sense})
	want := ATAStatus{Count: 0x81, LBA: 0x82, Device: 0x40, Status: 0x50}
	if err != nil || regs != want {
		t.Errorf("regs = %+v, err = %v, want %+v", regs, err, want)
	}
}

// A descriptor that is not first must still be found.
func TestParseStatusReturn_SkipsEarlierDescriptors(t *testing.T) {
	sense := append([]byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 26, 0x00, 0x0a, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0}, goodDescriptor()[8:]...)
	regs, err := parseStatusReturn(SGIOResult{Status: scsiCheckCondition, Sense: sense})
	if err != nil || regs.Count != 0xff {
		t.Errorf("regs = %+v, err = %v", regs, err)
	}
}

func TestPowerModeReader_SendsOneCheckPowerMode(t *testing.T) {
	var cdbs [][]byte
	reader := NewPowerModeReader(func(device string, cdb []byte) (SGIOResult, error) {
		cdbs = append(cdbs, append([]byte(nil), cdb...))
		return SGIOResult{Status: scsiCheckCondition, Sense: goodDescriptor()}, nil
	}, time.Second)
	got, err := reader.Read("/dev/sda")
	if err != nil || got.State != ActiveOrIdle {
		t.Fatalf("Read = %+v, %v", got, err)
	}
	if len(cdbs) != 1 || string(cdbs[0]) != string(checkPowerModeCDB[:]) {
		t.Errorf("sent % x, want exactly one CHECK POWER MODE", cdbs)
	}
}

func TestPowerModeReader_IoctlFailureIsUnreadable(t *testing.T) {
	reader := NewPowerModeReader(func(string, []byte) (SGIOResult, error) {
		return SGIOResult{}, ErrPassThroughDenied
	}, time.Second)
	got, err := reader.Read("/dev/sda")
	if err != nil || got.State != Unreadable || !errors.Is(got.Err, ErrPassThroughDenied) {
		t.Errorf("Read = %+v, %v; want UNREADABLE carrying the cause", got, err)
	}
}

func TestPowerModeReader_InvalidDeviceIsAnError(t *testing.T) {
	reader := NewPowerModeReader(func(string, []byte) (SGIOResult, error) {
		t.Error("an invalid path must not reach the ioctl")
		return SGIOResult{}, nil
	}, time.Second)
	if _, err := reader.Read("-y"); err == nil {
		t.Error("want an error for an invalid device path")
	}
}

// #211: a drive that stops answering is UNREADABLE, not an error, and is not
// sent a second command while the first is still stuck in the kernel.
func TestPowerModeReader_TimeoutIsUnreadableAndNotRepeated(t *testing.T) {
	release := make(chan struct{})
	var calls atomic.Int32
	var wg sync.WaitGroup
	wg.Add(1)
	reader := NewPowerModeReader(func(string, []byte) (SGIOResult, error) {
		if calls.Add(1) == 1 {
			defer wg.Done()
			<-release
		}
		return SGIOResult{Status: scsiCheckCondition, Sense: goodDescriptor()}, nil
	}, 20*time.Millisecond)

	got, err := reader.Read("/dev/sda")
	if err != nil || got.State != Unreadable || !errors.Is(got.Err, errPassThroughTimeout) {
		t.Fatalf("Read = %+v, %v; want UNREADABLE timeout", got, err)
	}
	got, _ = reader.Read("/dev/sda")
	if got.State != Unreadable || !errors.Is(got.Err, errPassThroughPending) || calls.Load() != 1 {
		t.Fatalf("second Read = %+v after %d calls; want pending with no new command", got, calls.Load())
	}
	if other, _ := reader.Read("/dev/sdb"); other.State != ActiveOrIdle {
		t.Errorf("another drive = %+v, want it read normally", other)
	}

	close(release)
	wg.Wait()
	deadline := time.Now().Add(time.Second)
	for {
		got, _ = reader.Read("/dev/sda")
		if got.State == ActiveOrIdle || time.Now().After(deadline) {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if got.State != ActiveOrIdle {
		t.Errorf("after the stuck call returned: %+v, want the drive read again", got)
	}
}
