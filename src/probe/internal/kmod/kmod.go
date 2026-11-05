// Package kmod says whether a kernel module is loaded, from sysfs alone: a stat
// that sends no drive anything and runs no binary (#427).
package kmod

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
)

// SysModule is where the kernel lists loaded modules; it is not namespaced, so a
// container sees the host's list.
const SysModule = "/sys/module"

var moduleName = regexp.MustCompile(`^[a-z0-9_]+$`)

var ErrBadName = errors.New("kmod: not a module name")

// Loaded is false only when the module's directory is absent. Any other stat
// failure is no answer, so a caller never reports "unloaded" on a broken /sys.
func Loaded(root, name string) (bool, error) {
	if !moduleName.MatchString(name) {
		return false, ErrBadName
	}
	info, err := os.Stat(filepath.Join(root, name))
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return info.IsDir(), nil
}

// Drivetemp reports the SATA temperature driver the spin-down remedy unloads.
// UNVALIDATED(#429): that the probe container's /sys/module is the host's. Wrong,
// and the driver reads unloaded on every NAS, which reads as the remedy applied.
func Drivetemp() (bool, error) { return Loaded(SysModule, "drivetemp") }
