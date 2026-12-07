package drives

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/test/hostsim"
)

func TestDecodePowerMode_ACSTableWithSmartctlNames(t *testing.T) {
	for count, want := range map[byte]powerMode{
		0xff: {"ACTIVE or IDLE", true},
		0x80: {"IDLE", false},
		0x81: {"IDLE_A", false},
		0x82: {"IDLE_B", false},
		0x83: {"IDLE_C", false},
		0x00: {"STANDBY", false},
		0x01: {"STANDBY_Y", false},
		0x40: {"UNKNOWN 0x40", false},
		0x41: {"UNKNOWN 0x41", false},
	} {
		if got := decodePowerMode(count); got != want {
			t.Errorf("decodePowerMode(0x%02x) = %+v, want %+v", count, got, want)
		}
	}
}

// Awake lets identity and EPC reads through, so it must hold for 0xff and for
// nothing else a drive might send, EPC idle included (#416).
func TestDecodePowerMode_AwakeOnlyAt0xff(t *testing.T) {
	for b := 0; b < 256; b++ {
		if got := decodePowerMode(byte(b)).awake; got != (b == 0xff) {
			t.Errorf("awake(0x%02x) = %v, want %v", b, got, b == 0xff)
		}
	}
}

func TestDecodePowerMode_UnlistedByteIsUnknownWithItsHex(t *testing.T) {
	for b := 0; b < 256; b++ {
		if _, listed := powerModes[byte(b)]; listed {
			continue
		}
		if got := decodePowerMode(byte(b)).name; got != fmt.Sprintf("UNKNOWN 0x%02x", b) {
			t.Fatalf("decodePowerMode(0x%02x) = %q, want UNKNOWN with its hex", b, got)
		}
	}
}

func checkCondition(t *testing.T, sgRaw string) SGIOResult {
	t.Helper()
	status, driver, sense, err := hostsim.PowerModeReply(sgRaw)
	if err != nil {
		t.Fatal(err)
	}
	return SGIOResult{Status: status, DriverStatus: driver, Sense: sense}
}

// capturedReplies are testdata/sgraw. smartctl is the ata_value smartctl 7.5 read
// at the same moment (README), -1 where it was not run.
var capturedReplies = []struct {
	file     string
	state    string
	smartctl int
	lba      uint32
	device   byte
}{
	{"hgst-ff-running.txt", "ACTIVE or IDLE", 255, 0, 0},
	{"hgst-ff-after-idle-immediate.txt", "ACTIVE or IDLE", -1, 0, 0},
	{"hgst-00-after-hdparm-y.txt", "STANDBY", 0, 0, 0},
	{"seagate-ff-running.txt", "ACTIVE or IDLE", 255, 0x81, 0x40},
	{"seagate-81-idle-a.txt", "IDLE_A", 129, 0x82, 0x40},
	{"seagate-82-after-idle-b.txt", "IDLE_B", -1, 0x82, 0x40},
	{"seagate-83-after-idle-c.txt", "IDLE_C", -1, 0x83, 0x40},
	{"seagate-ff-after-idle-c.txt", "ACTIVE or IDLE", -1, 0xff, 0x40},
	{"seagate-00-after-standby-z.txt", "STANDBY", 0, 0, 0x40},
}

// sg_raw prints decoded fields, so these pin the register values real drives
// returned; the sense bytes around them are built to SAT's layout.
func TestDecode_CapturedReplies(t *testing.T) {
	for _, tc := range capturedReplies {
		t.Run(tc.file, func(t *testing.T) {
			got := decodeReading(checkCondition(t, string(capture(t, "sgraw", tc.file))))
			if got.Registers == nil {
				t.Fatalf("decode failed: %v", got.Err)
			}
			if got.State != tc.state {
				t.Errorf("state = %q, want %q", got.State, tc.state)
			}
			if tc.smartctl >= 0 && int(got.Registers.Count) != tc.smartctl {
				t.Errorf("count = %d, smartctl read ata_value %d", got.Registers.Count, tc.smartctl)
			}
			if got.Registers.LBA != tc.lba || got.Registers.Device != tc.device || got.Registers.Status != 0x50 {
				t.Errorf("registers = %+v, want lba 0x%x device 0x%x status 0x50", got.Registers, tc.lba, tc.device)
			}
		})
	}
}

func TestDecode_EveryFixtureIsCovered(t *testing.T) {
	entries, err := fixtureDir(t, "sgraw")
	if err != nil {
		t.Fatal(err)
	}
	covered := map[string]bool{}
	for _, tc := range capturedReplies {
		covered[tc.file] = true
	}
	for _, name := range entries {
		if strings.HasSuffix(name, ".txt") && !covered[name] {
			t.Errorf("%s has no row in capturedReplies", name)
		}
	}
}

func descriptorSense(status byte) []byte {
	return []byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 14,
		0x09, 0x0c, 0, 0, 0, 0xff, 0, 0, 0, 0, 0, 0, 0x40, status}
}

func fixedSense(key, status, count byte) []byte {
	return []byte{0x70, 0, key, 0x00, status, 0x40, count, 10, 0, 0x82, 0, 0, 0x00, 0x1d}
}

func TestParseStatusReturn_Refusals(t *testing.T) {
	cc := func(sense []byte) SGIOResult { return SGIOResult{Status: scsiCheckCondition, Sense: sense} }
	for name, tc := range map[string]struct {
		res  SGIOResult
		want error
	}{
		"SATL ignored CK_COND":    {SGIOResult{Status: 0x00}, errNoCheckCondition},
		"busy":                    {SGIOResult{Status: 0x08}, errNoCheckCondition},
		"host error":              {SGIOResult{Status: scsiCheckCondition, HostStatus: 0x01, Sense: descriptorSense(0x50)}, errTransport},
		"driver error":            {SGIOResult{Status: scsiCheckCondition, DriverStatus: 0x06, Sense: descriptorSense(0x50)}, errTransport},
		"no sense":                {cc(nil), errNoStatusReturn},
		"not sense data":          {cc(make([]byte, 22)), errNoStatusReturn},
		"unknown response code":   {cc([]byte{0x7f, 0, 0, 0, 0, 0, 0, 0}), errNoStatusReturn},
		"no descriptors":          {cc([]byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 0}), errNoStatusReturn},
		"SCSI target refusing PT": {cc([]byte{0x72, 0x05, 0x20, 0x00, 0, 0, 0, 0}), errNoStatusReturn},
		"other descriptor only": {cc([]byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 12,
			0x00, 0x0a, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0}), errNoStatusReturn},
		"truncated descriptor": {cc(descriptorSense(0x50)[:18]), errNoStatusReturn},
		"short descriptor length": {cc([]byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 12,
			0x09, 0x0a, 0, 0, 0, 0xff, 0, 0, 0, 0, 0, 0}), errNoStatusReturn},
		"ATA error":                {cc(func() []byte { s := descriptorSense(0x51); s[1] = 0x0b; return s }()), errATAFailed},
		"BSY":                      {cc(descriptorSense(0xd0)), errATAFailed},
		"ERR with a recovered key": {cc(descriptorSense(0x51)), errATAFailed},
		"fixed: wrong ASC":         {cc([]byte{0x70, 0, 0x05, 0, 0, 0, 0, 10, 0, 0, 0, 0, 0x20, 0x00}), errNoStatusReturn},
		"fixed: too short":         {cc(fixedSense(0x01, 0x50, 0x81)[:13]), errNoStatusReturn},
		"fixed: no ATA status":     {cc(fixedSense(0x01, 0x00, 0x81)), errNoStatusReturn},
		"fixed: ERR set":           {cc(fixedSense(0x01, 0x51, 0x81)), errATAFailed},
		"fixed: bogus key":         {cc(fixedSense(0x0b, 0x50, 0x81)), errATAFailed},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := parseStatusReturn(tc.res)
			if !errors.Is(err, tc.want) {
				t.Errorf("err = %v, want %v", err, tc.want)
			}
			if got := decodeReading(tc.res); got.State != Unreadable || got.Registers != nil || got.Awake {
				t.Errorf("reading = %+v, want UNREADABLE, not awake, no registers", got)
			}
		})
	}
}

// smartctl's workaround (scsiata.cpp): a good ATA status outranks a bogus sense key.
func TestParseStatusReturn_GoodStatusOutranksBogusSenseKey(t *testing.T) {
	sense := descriptorSense(0x50)
	sense[1] = 0x0b
	regs, err := parseStatusReturn(SGIOResult{Status: scsiCheckCondition, Sense: sense})
	if err != nil || regs.Count != 0xff {
		t.Errorf("regs = %+v, err = %v, want 0xff", regs, err)
	}
}

func TestParseStatusReturn_FixedFormat(t *testing.T) {
	for _, key := range []byte{senseKeyNoSense, senseKeyRecovered} {
		regs, err := parseStatusReturn(SGIOResult{Status: scsiCheckCondition, Sense: fixedSense(key, 0x50, 0x81)})
		want := ATAStatus{Count: 0x81, LBA: 0x82, Device: 0x40, Status: 0x50}
		if err != nil || regs != want {
			t.Errorf("key 0x%x: regs = %+v, err = %v, want %+v", key, regs, err, want)
		}
	}
}

func TestParseStatusReturn_SkipsEarlierDescriptors(t *testing.T) {
	sense := append([]byte{0x72, 0x01, 0x00, 0x1d, 0, 0, 0, 26, 0x00, 0x0a, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0},
		descriptorSense(0x50)[8:]...)
	regs, err := parseStatusReturn(SGIOResult{Status: scsiCheckCondition, Sense: sense})
	if err != nil || regs.Count != 0xff {
		t.Errorf("regs = %+v, err = %v", regs, err)
	}
}

func goodReply(string) (SGIOResult, error) {
	return SGIOResult{Status: scsiCheckCondition, Sense: descriptorSense(0x50)}, nil
}

func TestPowerModeReader_ReadsAndDecodes(t *testing.T) {
	var devices []string
	reader := newPowerModeReader(func(device string) (SGIOResult, error) {
		devices = append(devices, device)
		return goodReply(device)
	}, time.Second)
	got, err := reader.Read("/dev/sda")
	if err != nil || got.State != ActiveOrIdle || !got.Awake || got.Registers == nil {
		t.Fatalf("Read = %+v, %v", got, err)
	}
	if len(devices) != 1 || devices[0] != "/dev/sda" {
		t.Errorf("sent to %v, want one command to /dev/sda", devices)
	}
}

func TestPowerModeReader_PassThroughFailureIsUnreadable(t *testing.T) {
	reader := newPowerModeReader(func(string) (SGIOResult, error) {
		return SGIOResult{}, ErrPassThroughDenied
	}, time.Second)
	got, err := reader.Read("/dev/sda")
	if err != nil || got.State != Unreadable || !errors.Is(got.Err, ErrPassThroughDenied) {
		t.Errorf("Read = %+v, %v; want UNREADABLE carrying the cause", got, err)
	}
}

func TestPowerModeReader_InvalidDeviceIsAnError(t *testing.T) {
	reader := newPowerModeReader(func(string) (SGIOResult, error) {
		t.Error("an invalid path must not reach the pass-through")
		return SGIOResult{}, nil
	}, time.Second)
	for _, device := range []string{"-y", "/dev/../etc/passwd", "/dev/sd a"} {
		if _, err := reader.Read(device); err == nil {
			t.Errorf("Read(%q): want an error", device)
		}
	}
}

// blockingReply holds every call until release is closed, counting them.
type blockingReply struct {
	release chan struct{}
	calls   atomic.Int32
}

func (b *blockingReply) send(device string) (SGIOResult, error) {
	b.calls.Add(1)
	<-b.release
	return goodReply(device)
}

// Overlapping callers share one command and one answer.
func TestPowerModeReader_OverlappingReadsShareOneCommand(t *testing.T) {
	reply := &blockingReply{release: make(chan struct{})}
	reader := newPowerModeReader(reply.send, 5*time.Second)

	const callers = 8
	var wg, ready sync.WaitGroup
	results := make([]PowerReading, callers)
	for i := range callers {
		wg.Add(1)
		ready.Add(1)
		go func() {
			defer wg.Done()
			ready.Done()
			results[i], _ = reader.Read("/dev/sda")
		}()
	}
	ready.Wait()
	time.Sleep(50 * time.Millisecond)
	close(reply.release)
	wg.Wait()

	if n := reply.calls.Load(); n != 1 {
		t.Errorf("%d commands for %d overlapping reads, want 1", n, callers)
	}
	for i, got := range results {
		if got.State != ActiveOrIdle || got.CheckedAt.IsZero() || !got.CheckedAt.Equal(results[0].CheckedAt) {
			t.Errorf("caller %d = %+v, want the shared observation at %v", i, got, results[0].CheckedAt)
		}
	}
}

// #211: a drive that stops answering is UNREADABLE, not an error. Once a caller
// has given up, later ones are told so at once and no second command is sent.
func TestPowerModeReader_TimeoutThenPendingUntilItReturns(t *testing.T) {
	reply := &blockingReply{release: make(chan struct{})}
	reader := newPowerModeReader(reply.send, 20*time.Millisecond)

	got, err := reader.Read("/dev/sda")
	if err != nil || got.State != Unreadable || !got.CheckedAt.IsZero() || !errors.Is(got.Err, errPassThroughTimeout) {
		t.Fatalf("Read = %+v, %v; want UNREADABLE timeout", got, err)
	}
	start := time.Now()
	got, _ = reader.Read("/dev/sda")
	if !errors.Is(got.Err, errPassThroughPending) || !got.CheckedAt.IsZero() || time.Since(start) > 10*time.Millisecond {
		t.Fatalf("second Read = %+v after %v; want pending at once", got, time.Since(start))
	}
	if other, _ := newPowerModeReader(goodReply, time.Second).Read("/dev/sdb"); other.State != ActiveOrIdle {
		t.Errorf("another reader = %+v", other)
	}
	if n := reply.calls.Load(); n != 1 {
		t.Fatalf("%d commands while the first was stuck, want 1", n)
	}

	close(reply.release)
	deadline := time.Now().Add(time.Second)
	for got.State != ActiveOrIdle && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
		got, _ = reader.Read("/dev/sda")
	}
	if got.State != ActiveOrIdle || got.CheckedAt.Before(start) || reply.calls.Load() != 2 {
		t.Errorf("after the stuck call returned: %+v with %d commands, want the drive read again", got, reply.calls.Load())
	}
}

// A caller that arrives while the first is still inside its wait joins it.
func TestPowerModeReader_LateJoinerWaitsOnTheSameCall(t *testing.T) {
	reply := &blockingReply{release: make(chan struct{})}
	reader := newPowerModeReader(reply.send, 200*time.Millisecond)
	first := make(chan PowerReading)
	go func() { r, _ := reader.Read("/dev/sda"); first <- r }()
	for reply.calls.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	go func() { time.Sleep(20 * time.Millisecond); close(reply.release) }()
	second, _ := reader.Read("/dev/sda")
	if second.State != ActiveOrIdle || (<-first).State != ActiveOrIdle || reply.calls.Load() != 1 {
		t.Errorf("second = %+v with %d commands, want one shared answer", second, reply.calls.Load())
	}
}

func TestPowerModeReader_CheckedAtUsesWakeBracketEdges(t *testing.T) {
	for _, count := range []byte{0x00, 0x01, 0xff, 0x81} {
		var observed time.Time
		reader := newPowerModeReader(func(device string) (SGIOResult, error) {
			res, err := goodReply(device)
			if err != nil {
				return res, err
			}
			res.Sense[13] = count
			observed = time.Now()
			return res, nil
		}, time.Second)
		got, err := reader.Read("/dev/sda")
		if err != nil || got.Registers == nil || got.Registers.Count != count || got.CheckedAt.IsZero() {
			t.Fatalf("0x%02x reading = %+v, %v", count, got, err)
		}
		standby := count == 0x00 || count == 0x01
		if standby && got.CheckedAt.After(observed) || !standby && got.CheckedAt.Before(observed) {
			t.Errorf("0x%02x checked_at = %v, reply arrived around %v", count, got.CheckedAt, observed)
		}
	}
}

func TestPowerModeReader_PrefersIoctlTimestamps(t *testing.T) {
	submitted := time.UnixMilli(1000)
	completed := submitted.Add(time.Millisecond)
	for _, count := range []byte{0x00, 0xff} {
		reader := newPowerModeReader(func(device string) (SGIOResult, error) {
			res, err := goodReply(device)
			res.Sense[13] = count
			res.submittedAt = submitted
			res.completedAt = completed
			return res, err
		}, time.Second)
		reading, err := reader.Read("/dev/sda")
		want := completed
		if count == 0x00 {
			want = submitted
		}
		if err != nil || !reading.CheckedAt.Equal(want) {
			t.Errorf("0x%02x checked_at = %v, err = %v, want %v", count, reading.CheckedAt, err, want)
		}
	}
}
