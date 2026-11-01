//go:build linux

package drives

import (
	"errors"
	"fmt"
	"runtime"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// <scsi/sg.h>; x/sys/unix carries neither the request nor the header.
const (
	sgIO         = 0x2285
	sgDxferNone  = -1
	senseBufSize = 32
)

// smartctl's own SG_IO timeout for a SAT command. Ours must never be the reason
// the kernel aborts a command and runs error handling against a spinning-up
// drive; PowerModeReader bounds how long the probe waits instead.
const sgTimeout = 60 * time.Second

type sgIOHdr struct {
	InterfaceID    int32
	DxferDirection int32
	CmdLen         uint8
	MxSbLen        uint8
	IovecCount     uint16
	DxferLen       uint32
	Dxferp         *byte
	Cmdp           *byte
	Sbp            *byte
	Timeout        uint32
	Flags          uint32
	PackID         int32
	UsrPtr         *byte
	Status         uint8
	MaskedStatus   uint8
	MsgStatus      uint8
	SbLenWr        uint8
	HostStatus     uint16
	DriverStatus   uint16
	Resid          int32
	Duration       uint32
	Info           uint32
}

// SGIO sends one no-data command to the whole disk behind device. It is the
// probe's one drive command outside hostcmd, a documented exception beside
// fanotify's (see the internal/hostcmd row of src/probe/CLAUDE.md).
func SGIO(device string, cdb []byte) (SGIOResult, error) {
	path := "/dev/" + KernelName(device)
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return SGIOResult{}, wrapErrno("open "+path, err)
	}
	defer unix.Close(fd)

	cmd := append([]byte(nil), cdb...)
	sense := make([]byte, senseBufSize)
	hdr := sgIOHdr{
		InterfaceID:    'S',
		DxferDirection: sgDxferNone,
		CmdLen:         uint8(len(cmd)),
		MxSbLen:        uint8(len(sense)),
		Cmdp:           &cmd[0],
		Sbp:            &sense[0],
		Timeout:        uint32(sgTimeout.Milliseconds()),
	}
	_, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), sgIO, uintptr(unsafe.Pointer(&hdr)))
	runtime.KeepAlive(cmd)
	runtime.KeepAlive(sense)
	if errno != 0 {
		return SGIOResult{}, wrapErrno("SG_IO on "+path, errno)
	}
	return SGIOResult{
		Status:       hdr.Status,
		HostStatus:   hdr.HostStatus,
		DriverStatus: hdr.DriverStatus,
		Sense:        sense[:min(int(hdr.SbLenWr), len(sense))],
	}, nil
}

func wrapErrno(what string, err error) error {
	if errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES) {
		return fmt.Errorf("%w: %s: %w", ErrPassThroughDenied, what, err)
	}
	return fmt.Errorf("%s: %w", what, err)
}
