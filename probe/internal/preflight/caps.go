package preflight

import (
	"bufio"
	"bytes"
	"fmt"
	"strconv"
	"strings"
)

// Linux capability bit numbers (see capability.h). Only the two the probe
// depends on are named here.
const (
	capSysRawio = 17 // hdparm -y (STANDBY IMMEDIATE) — the one mutating path
	capSysAdmin = 21 // fanotify_init, and nsenter into PID 1's mount namespace
)

// parseCapEff extracts the effective capability bitmask from /proc/self/status.
//
// Reading the mask is the only non-destructive way to check CAP_SYS_RAWIO: the
// alternative is to actually attempt the privileged operation, and the probe's
// only CAP_SYS_RAWIO operation is `hdparm -y`, which parks a drive. A preflight
// check that spins down a disk to prove it can spin down a disk is not a check
// anyone wants at boot.
//
// CAP_SYS_ADMIN is checked here too, but as a *diagnosis* rather than the
// verdict — fanotifySupported below is the real runtime probe for it, because
// the mask being set does not guarantee the kernel permits fanotify.
func parseCapEff(status []byte) (uint64, error) {
	sc := bufio.NewScanner(bytes.NewReader(status))
	for sc.Scan() {
		rest, found := strings.CutPrefix(sc.Text(), "CapEff:")
		if !found {
			continue
		}
		mask, err := strconv.ParseUint(strings.TrimSpace(rest), 16, 64)
		if err != nil {
			return 0, fmt.Errorf("parsing CapEff %q: %w", strings.TrimSpace(rest), err)
		}
		return mask, nil
	}
	return 0, fmt.Errorf("no CapEff line in process status")
}

func hasCap(mask uint64, bit uint) bool {
	return mask&(1<<bit) != 0
}
