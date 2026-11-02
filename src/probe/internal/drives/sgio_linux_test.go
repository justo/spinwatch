//go:build linux

package drives

import (
	"errors"
	"testing"
	"unsafe"

	"golang.org/x/sys/unix"
)

func TestCheckPowerModeCDB_IsTheValidatedCommand(t *testing.T) {
	want := [16]byte{0x85, 0x06, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xe5, 0}
	if checkPowerModeCDB != want {
		t.Errorf("CDB = % x, want % x (#407's sg_raw command)", checkPowerModeCDB, want)
	}
}

// The kernel reads this struct by C layout: sizeof(sg_io_hdr_t) is 88 on 64-bit.
func TestSGIOHdr_MatchesKernelLayout(t *testing.T) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skip("layout pinned for 64-bit only")
	}
	if size := unsafe.Sizeof(sgIOHdr{}); size != 88 {
		t.Errorf("sizeof(sgIOHdr) = %d, want 88", size)
	}
	for name, offsets := range map[string][2]uintptr{
		"dxferp":  {unsafe.Offsetof(sgIOHdr{}.Dxferp), 16},
		"timeout": {unsafe.Offsetof(sgIOHdr{}.Timeout), 40},
		"usr_ptr": {unsafe.Offsetof(sgIOHdr{}.UsrPtr), 56},
		"status":  {unsafe.Offsetof(sgIOHdr{}.Status), 64},
		"info":    {unsafe.Offsetof(sgIOHdr{}.Info), 80},
	} {
		if offsets[0] != offsets[1] {
			t.Errorf("offsetof(%s) = %d, want %d", name, offsets[0], offsets[1])
		}
	}
}

// The real ioctl, against a device that is not SCSI: the kernel refuses SG_IO.
func TestCheckPowerMode_RealIoctlOnNonSCSIDevice(t *testing.T) {
	_, err := checkPowerMode("/dev/null")
	if !errors.Is(err, unix.ENOTTY) {
		t.Errorf("err = %v, want ENOTTY from SG_IO on /dev/null", err)
	}
	if errors.Is(err, ErrPassThroughDenied) {
		t.Error("ENOTTY is not a permission refusal")
	}
}

func TestCheckPowerMode_MissingDeviceIsAnError(t *testing.T) {
	if _, err := checkPowerMode("/dev/spinwatch-no-such-disk"); !errors.Is(err, unix.ENOENT) {
		t.Errorf("err = %v, want ENOENT", err)
	}
}

func TestCheckPowerMode_RefusesAnInvalidPath(t *testing.T) {
	for _, device := range []string{"-y", "/etc/passwd", "/dev/../etc/passwd"} {
		if _, err := checkPowerMode(device); err == nil || errors.Is(err, unix.ENOENT) {
			t.Errorf("checkPowerMode(%q) = %v, want a validation error before any open", device, err)
		}
	}
}

func TestWrapErrno_PermissionRefusalsAreDenied(t *testing.T) {
	for errno, denied := range map[unix.Errno]bool{
		unix.EPERM:  true,
		unix.EACCES: true,
		unix.ENOTTY: false,
		unix.EIO:    false,
	} {
		err := wrapErrno("SG_IO on /dev/sda", errno)
		if errors.Is(err, ErrPassThroughDenied) != denied {
			t.Errorf("%v: denied = %v, want %v", errno, !denied, denied)
		}
		if !errors.Is(err, errno) {
			t.Errorf("%v: the errno must stay matchable, got %v", errno, err)
		}
	}
}
