package drives

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// Unreadable is reported when the drive is present but its power mode could not
// be determined (#204/#211/#212). Every alternative is a lie: STANDBY renders a
// dead drive as the best-behaved one on the dashboard, ACTIVE is the same
// mistake pointing the other way, and dropping it from /drives raises
// drive_vanished ("check power and cabling") for hardware that is plugged in
// and answering.
const Unreadable = "UNREADABLE"

// Unsupported is a drive whose power state is deliberately not read: a SCSI
// transport, which no command we send can be validated against yet (#355).
const Unsupported = "UNSUPPORTED"

// ActiveOrIdle is 0xff, the only reading that says the drive is fully awake.
const ActiveOrIdle = "ACTIVE or IDLE"

// smartctl 7.5's names for the CHECK POWER MODE count byte (ataprint.cpp,
// ataPrintMain), so the raw_state core stores is the same whichever tool read it.
var powerModeNames = map[byte]string{
	0xff: ActiveOrIdle,
	0x81: "IDLE_A",
	0x82: "IDLE_B",
	0x83: "IDLE_C",
	0x00: "STANDBY",
	// UNVALIDATED(#407): never read off a drive, only from the ACS table. A drive that sends one
	// still decodes, but a wrong name here would be stored as that drive's history.
	0x01: "STANDBY_Y",
	0x80: "IDLE",
	0x40: "ACTIVE_NV_DOWN",
	0x41: "ACTIVE_NV_UP",
}

// PowerModeName decodes a CHECK POWER MODE count byte. A byte outside the ACS
// table keeps its hex, so it can never be mistaken for, or tiered as, a known state.
func PowerModeName(count byte) string {
	if name, ok := powerModeNames[count]; ok {
		return name
	}
	return fmt.Sprintf("UNKNOWN 0x%02x", count)
}

// ATAStatus is the register set a CK_COND pass-through hands back. Count is the
// power mode; the rest is served raw because its meaning varies by drive (#407:
// a Seagate's LBA moves with its idle state, an HGST's stays zero).
type ATAStatus struct {
	Error  byte   `json:"error"`
	Count  byte   `json:"count"`
	LBA    uint32 `json:"lba"`
	Device byte   `json:"device"`
	Status byte   `json:"status"`
}

// PowerReading is one tick's power state. Registers is nil unless the drive
// answered; Err says why State is Unreadable.
type PowerReading struct {
	State     string
	Registers *ATAStatus
	Err       error
}

// SGIOResult is what the kernel returns from one SG_IO: SCSI status, transport
// status, and the sense bytes it wrote.
type SGIOResult struct {
	Status       byte
	HostStatus   uint16
	DriverStatus uint16
	Sense        []byte
}

// SGIOFn sends one no-data SCSI command; SGIO is the real one.
type SGIOFn func(device string, cdb []byte) (SGIOResult, error)

// ATA PASS-THROUGH(16), non-data protocol, CK_COND set so the registers come
// back as sense data, carrying CHECK POWER MODE (E5h). Byte for byte what #407
// validated with sg_raw.
var checkPowerModeCDB = [16]byte{0x85, 0x06, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xe5, 0}

const (
	scsiCheckCondition = 0x02
	driverSense        = 0x08

	senseKeyNoSense   = 0x0
	senseKeyRecovered = 0x1

	ataStatusReturn = 0x09
	ataBSY          = 0x80
	ataDRDY         = 0x40
	ataERR          = 0x01
)

var (
	ErrPassThroughDenied = errors.New("SG_IO refused: the probe needs CAP_SYS_RAWIO and /dev access")

	errPassThroughTimeout = errors.New("CHECK POWER MODE timed out")
	errPassThroughPending = errors.New("an earlier CHECK POWER MODE on this drive has not returned")
	errTransport          = errors.New("pass-through failed in transport")
	errNoCheckCondition   = errors.New("pass-through returned no CHECK CONDITION, so no registers")
	errNoStatusReturn     = errors.New("sense data carries no ATA Status Return")
	errATAFailed          = errors.New("CHECK POWER MODE failed on the drive")
)

// parseStatusReturn reads the ATA registers out of a CK_COND pass-through's
// sense data, accepting what smartctl's SAT layer accepts (scsiata.cpp).
func parseStatusReturn(res SGIOResult) (ATAStatus, error) {
	if res.HostStatus != 0 || res.DriverStatus&^driverSense != 0 {
		return ATAStatus{}, fmt.Errorf("%w: host 0x%02x driver 0x%02x", errTransport, res.HostStatus, res.DriverStatus)
	}
	if res.Status != scsiCheckCondition {
		return ATAStatus{}, fmt.Errorf("%w (status 0x%02x)", errNoCheckCondition, res.Status)
	}
	sense := res.Sense
	if len(sense) < 8 || sense[0]&0x70 != 0x70 {
		return ATAStatus{}, fmt.Errorf("%w: %d sense bytes", errNoStatusReturn, len(sense))
	}

	var regs ATAStatus
	var keyOK bool
	switch sense[0] & 0x7f {
	case 0x72, 0x73:
		desc := findDescriptor(sense, ataStatusReturn)
		if desc == nil {
			return ATAStatus{}, errNoStatusReturn
		}
		regs = ATAStatus{
			Error:  desc[3],
			Count:  desc[5],
			LBA:    uint32(desc[7]) | uint32(desc[9])<<8 | uint32(desc[11])<<16,
			Device: desc[12],
			Status: desc[13],
		}
		key := sense[1] & 0x0f
		// smartctl's workaround for SATLs that set a bogus sense key on a good return.
		keyOK = key == senseKeyNoSense || key == senseKeyRecovered || regs.Status&(ataBSY|ataDRDY|ataERR) == ataDRDY
	case 0x70, 0x71:
		// UNVALIDATED(#407): fixed-format registers (SAT-3 12.2.2.7) are uncaptured. Misread
		// offsets would serve a wrong power state; a shape not matched here reads UNREADABLE.
		if len(sense) < 14 || sense[12] != 0x00 || sense[13] != 0x1d || sense[4] == 0 {
			return ATAStatus{}, errNoStatusReturn
		}
		regs = ATAStatus{
			Error:  sense[3],
			Status: sense[4],
			Device: sense[5],
			Count:  sense[6],
			LBA:    uint32(sense[9]) | uint32(sense[10])<<8 | uint32(sense[11])<<16,
		}
		key := sense[2] & 0x0f
		keyOK = key == senseKeyNoSense || key == senseKeyRecovered
	default:
		return ATAStatus{}, fmt.Errorf("%w: response code 0x%02x", errNoStatusReturn, sense[0]&0x7f)
	}

	if !keyOK || regs.Status&(ataBSY|ataERR) != 0 {
		return regs, fmt.Errorf("%w: status 0x%02x error 0x%02x", errATAFailed, regs.Status, regs.Error)
	}
	return regs, nil
}

// findDescriptor returns a complete 14-byte descriptor of the given type from
// descriptor-format sense data, or nil.
func findDescriptor(sense []byte, want byte) []byte {
	end := min(len(sense), 8+int(sense[7]))
	for i := 8; i+1 < end; {
		length := int(sense[i+1]) + 2
		if sense[i] == want && length >= 14 && i+14 <= end {
			return sense[i : i+14]
		}
		i += length
	}
	return nil
}

// DefaultPowerModeWait matches the smartctl limit it replaces (#212), so a hung
// drive reads UNREADABLE on the same schedule as before (#211).
const DefaultPowerModeWait = 10 * time.Second

// PowerModeReader issues CHECK POWER MODE, the one command each ATA drive gets
// per tick (#407). The IDENTIFY that smartctl --info adds restarts some drives'
// idle timers; CHECK POWER MODE alone was shown not to.
type PowerModeReader struct {
	sgio SGIOFn
	wait time.Duration

	mu      sync.Mutex
	pending map[string]bool
}

func NewPowerModeReader(sgio SGIOFn, wait time.Duration) *PowerModeReader {
	return &PowerModeReader{sgio: sgio, wait: wait, pending: map[string]bool{}}
}

// Read reports the drive's power state without waking it. Every failure to get
// an answer is Unreadable; only an invalid device path is an error.
//
// The ioctl cannot be cancelled, so a drive that outlasts the wait is left to
// finish on its own and is not sent another command until it does.
func (r *PowerModeReader) Read(device string) (PowerReading, error) {
	if err := hostcmd.ValidateDevice(device); err != nil {
		return PowerReading{}, err
	}
	r.mu.Lock()
	if r.pending[device] {
		r.mu.Unlock()
		return PowerReading{State: Unreadable, Err: errPassThroughPending}, nil
	}
	r.pending[device] = true
	r.mu.Unlock()

	type answer struct {
		res SGIOResult
		err error
	}
	done := make(chan answer, 1)
	go func() {
		res, err := r.sgio(device, checkPowerModeCDB[:])
		r.mu.Lock()
		delete(r.pending, device)
		r.mu.Unlock()
		done <- answer{res, err}
	}()

	timer := time.NewTimer(r.wait)
	defer timer.Stop()
	select {
	case got := <-done:
		if got.err != nil {
			return PowerReading{State: Unreadable, Err: got.err}, nil
		}
		return decodeReading(got.res), nil
	case <-timer.C:
		return PowerReading{State: Unreadable, Err: errPassThroughTimeout}, nil
	}
}

func decodeReading(res SGIOResult) PowerReading {
	regs, err := parseStatusReturn(res)
	if err != nil {
		return PowerReading{State: Unreadable, Err: err}
	}
	return PowerReading{State: PowerModeName(regs.Count), Registers: &regs}
}
