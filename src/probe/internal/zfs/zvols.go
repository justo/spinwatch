package zfs

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
)

// ZvolRoot is where OpenZFS's udev rule (60-zvol.rules) links each zvol by name.
const ZvolRoot = "/dev/zvol"

var errFound = errors.New("found")

// HasZvols reports whether any zvol of pool is linked under root, a readdir on devtmpfs that sends no
// drive anything. A zvol's partitions and visible snapshots are links too, and imply the zvol.
// UNVALIDATED(#677): every zvol a host process can write is linked in the probe's /dev. If not, a pool
// with zvols reads as having none and its flushes keep naming file writers as complete.
func HasZvols(root, pool string) (bool, error) {
	err := filepath.WalkDir(filepath.Join(root, pool), func(_ string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !entry.IsDir() {
			return errFound
		}
		return nil
	})
	switch {
	case errors.Is(err, errFound):
		return true, nil
	case err == nil || errors.Is(err, os.ErrNotExist):
		return false, nil
	default:
		return false, err
	}
}
