package capture

import (
	"bytes"

	"github.com/justo/spinwatch/src/probe/internal/mounttable"
)

// OwnZFSMounts is the container's own mountpoint → dataset table, the half of
// poolAccess the host's table cannot supply.
func OwnZFSMounts() (map[string]string, error) {
	return readOwnMounts("/proc/self/mountinfo", defaultWatchedFSType)
}

func readOwnMounts(path, fsType string) (map[string]string, error) {
	mounts, err := mounttable.Read(path)
	if err != nil {
		return nil, err
	}
	return mounttable.Visible(mounts, fsType), nil
}

// isFSType reports whether a mountinfo line mounts fsType — the first field
// after " - ", the only unescaped space in the format.
func isFSType(line []byte, fsType string) bool {
	separator := bytes.Index(line, []byte(" - "))
	if separator < 0 {
		return false
	}
	rest := line[separator+len(" - "):]
	if !bytes.HasPrefix(rest, []byte(fsType)) {
		return false
	}
	return len(rest) == len(fsType) || rest[len(fsType)] == ' '
}
