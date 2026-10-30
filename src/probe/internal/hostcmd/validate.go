package hostcmd

import (
	"fmt"
	"regexp"
)

// Every segment must start alphanumeric and exclude whitespace and shell
// metacharacters, so no accepted path can be read as a flag (-y, --foo) or
// traverse with `..` when a host binary runs it as host root. Nesting under
// /dev is allowed because the kernel's stable-name symlinks
// (/dev/disk/by-id/…, /dev/mapper/…) live there.
var devicePattern = regexp.MustCompile(`^/dev/[A-Za-z0-9][A-Za-z0-9_.:+-]*(?:/[A-Za-z0-9][A-Za-z0-9_.:+-]*)*$`)

// ZFS pool names must begin with a letter, which also stops one being parsed
// as a flag.
var poolPattern = regexp.MustCompile(`^[a-zA-Z][a-zA-Z0-9_.:-]*$`)

// ValidateDevice gates every device path before it reaches a host binary.
func ValidateDevice(device string) error {
	if !devicePattern.MatchString(device) {
		return fmt.Errorf("invalid device path %q", device)
	}
	return nil
}

func validatePool(pool string) error {
	if !poolPattern.MatchString(pool) {
		return fmt.Errorf("invalid pool name %q", pool)
	}
	return nil
}
