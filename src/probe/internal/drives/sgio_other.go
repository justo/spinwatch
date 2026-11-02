//go:build !linux

package drives

import "errors"

// checkPowerMode exists only on Linux; elsewhere every drive reads UNREADABLE.
func checkPowerMode(string) (SGIOResult, error) {
	return SGIOResult{}, errors.New("SG_IO is Linux-only")
}
