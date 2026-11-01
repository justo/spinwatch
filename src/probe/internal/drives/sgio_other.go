//go:build !linux

package drives

import "errors"

// SGIO exists only on Linux; elsewhere every drive reads UNREADABLE.
func SGIO(string, []byte) (SGIOResult, error) {
	return SGIOResult{}, errors.New("SG_IO is Linux-only")
}
