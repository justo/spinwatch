package capture

import "github.com/justo/spinwatch/src/probe/internal/mounttable"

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
