package drives

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// Unreadable: present, power mode undetermined (#204/#211/#212). STANDBY would
// show a dead drive as the best-behaved one, ACTIVE the reverse, and dropping it
// from /drives raises drive_vanished for hardware that is plugged in and answering.
const Unreadable = "UNREADABLE"

// Unsupported is a drive whose power state is deliberately not read: a SCSI
// transport, which no command we send can be validated against yet (#355).
const Unsupported = "UNSUPPORTED"

// ActiveOrIdle is 0xff, the only reading that says the drive is fully awake.
const ActiveOrIdle = "ACTIVE or IDLE"

// awake is 0xff's alone: the one state in which the probe sends a drive anything
// beyond CHECK POWER MODE, identity and EPC reads alike (#408, #416).
type powerMode struct {
	name  string
	awake bool
}

// smartctl 7.5's names for the CHECK POWER MODE count byte (ataprint.cpp,
// ataPrintMain), so the raw_state core stores is the same whichever tool read it.
var powerModes = map[byte]powerMode{
	0xff: {ActiveOrIdle, true},
	0x81: {"IDLE_A", false},
	0x82: {"IDLE_B", false},
	0x83: {"IDLE_C", false},
	0x00: {"STANDBY", false},
	0x01: {"STANDBY_Y", false},
	0x80: {"IDLE", false},
}

// decodePowerMode names a count byte. A byte outside the ACS table keeps its hex
// and is never awake, so it can neither be tiered nor let a drive command through.
func decodePowerMode(count byte) powerMode {
	if mode, ok := powerModes[count]; ok {
		return mode
	}
	return powerMode{name: fmt.Sprintf("UNKNOWN 0x%02x", count)}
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

// PowerReading is one tick's power state. Awake gates every command beyond this
// one; Registers is nil unless the drive answered; Err says why State is Unreadable.
type PowerReading struct {
	State     string
	Awake     bool
	Registers *ATAStatus
	CheckedAt time.Time
	Err       error

	submittedAt time.Time
}

func unreadable(err error) PowerReading { return PowerReading{State: Unreadable, Err: err} }

// SGIOResult is what the kernel returns from one SG_IO: SCSI status, transport
// status, and the sense bytes it wrote.
type SGIOResult struct {
	Status       byte
	HostStatus   uint16
	DriverStatus uint16
	Sense        []byte

	submittedAt time.Time
	completedAt time.Time
}

// PassThroughFn sends CHECK POWER MODE to a /dev/<kernel name> path; the real one
// is checkPowerMode, whose command is fixed.
type PassThroughFn func(device string) (SGIOResult, error)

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
	errPassThroughPending = errors.New("an earlier CHECK POWER MODE on this drive timed out and has not returned")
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
		// UNVALIDATED(#355): fixed-format registers (SAT-3 12.2.2.7) are uncaptured. Misread
		// offsets would serve a wrong power state; a shape not matched here reads UNREADABLE.
		// As in smartctl: no descriptor type marks these bytes, so ASC/ASCQ must, and no key workaround.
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

func decodeReading(res SGIOResult) PowerReading {
	regs, err := parseStatusReturn(res)
	if err != nil {
		return unreadable(err)
	}
	mode := decodePowerMode(regs.Count)
	return PowerReading{State: mode.name, Awake: mode.awake, Registers: &regs}
}

// DefaultPowerModeWait sits under core's 5s /drives budget, so a slow drive reads
// UNREADABLE inside it instead of costing every drive that tick.
const DefaultPowerModeWait = 3 * time.Second

// powerCall is one CHECK POWER MODE in flight, shared by every Read that
// overlaps it. abandoned is guarded by powerModeReader.mu.
type powerCall struct {
	done      chan struct{}
	reading   PowerReading
	abandoned bool
}

type powerModeReader struct {
	passThrough PassThroughFn
	wait        time.Duration

	mu    sync.Mutex
	calls map[string]*powerCall
}

func newPowerModeReader(passThrough PassThroughFn, wait time.Duration) *powerModeReader {
	return &powerModeReader{passThrough: passThrough, wait: wait, calls: map[string]*powerCall{}}
}

// Read reports the power state without waking the drive; any failure is Unreadable.
// Overlapping reads share one command, and since the ioctl cannot be cancelled, a
// drive a caller gave up on is sent nothing more until it returns.
func (r *powerModeReader) Read(device string) (PowerReading, error) {
	if err := hostcmd.ValidateDevice(device); err != nil {
		return PowerReading{}, err
	}
	r.mu.Lock()
	call := r.calls[device]
	if call != nil && call.abandoned {
		r.mu.Unlock()
		return unreadable(errPassThroughPending), nil
	}
	if call == nil {
		call = &powerCall{done: make(chan struct{})}
		r.calls[device] = call
		go r.run(device, call)
	}
	r.mu.Unlock()

	timer := time.NewTimer(r.wait)
	defer timer.Stop()
	select {
	case <-call.done:
		r.mu.Lock()
		abandoned := call.abandoned
		r.mu.Unlock()
		reading := call.reading
		if abandoned {
			reading.CheckedAt = time.Time{}
		}
		return reading, nil
	case <-timer.C:
		r.mu.Lock()
		call.abandoned = true
		r.mu.Unlock()
		return unreadable(errPassThroughTimeout), nil
	}
}

func (r *powerModeReader) run(device string, call *powerCall) {
	submitted := time.Now()
	res, err := r.passThrough(device)
	completed := time.Now()
	if err != nil {
		call.reading = unreadable(err)
	} else {
		call.reading = decodeReading(res)
		if !res.submittedAt.IsZero() {
			submitted, completed = res.submittedAt, res.completedAt
		}
		call.reading.submittedAt = submitted
		if call.reading.Registers != nil {
			count := call.reading.Registers.Count
			switch {
			case count == 0x00 || count == 0x01:
				// A wake between the standby observation and its reply still belongs in the bracket.
				call.reading.CheckedAt = submitted
			case powerModes[count].name != "":
				call.reading.CheckedAt = completed
			}
		}
	}
	r.mu.Lock()
	delete(r.calls, device)
	close(call.done)
	r.mu.Unlock()
}
