//go:build linux

package drives

import (
	"testing"
	"unsafe"
)

// The kernel reads this struct by C layout: sizeof(sg_io_hdr_t) is 88 on 64-bit.
func TestSGIOHdr_MatchesKernelLayout(t *testing.T) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skip("layout pinned for 64-bit only")
	}
	if size := unsafe.Sizeof(sgIOHdr{}); size != 88 {
		t.Errorf("sizeof(sgIOHdr) = %d, want 88", size)
	}
	for name, got := range map[string]uintptr{
		"dxferp":  unsafe.Offsetof(sgIOHdr{}.Dxferp),
		"timeout": unsafe.Offsetof(sgIOHdr{}.Timeout),
		"usr_ptr": unsafe.Offsetof(sgIOHdr{}.UsrPtr),
		"status":  unsafe.Offsetof(sgIOHdr{}.Status),
		"info":    unsafe.Offsetof(sgIOHdr{}.Info),
	} {
		want := map[string]uintptr{"dxferp": 16, "timeout": 40, "usr_ptr": 56, "status": 64, "info": 80}[name]
		if got != want {
			t.Errorf("offsetof(%s) = %d, want %d", name, got, want)
		}
	}
}

func TestSGIO_MissingDeviceIsAnError(t *testing.T) {
	t.Setenv("SPINWATCH_SYS_BLOCK", t.TempDir())
	if _, err := SGIO("/dev/spinwatch-no-such-disk", checkPowerModeCDB[:]); err == nil {
		t.Error("want an error opening a device that does not exist")
	}
}
