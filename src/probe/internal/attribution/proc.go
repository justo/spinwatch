package attribution

import (
	"path/filepath"
	"strconv"
)

// procReader locates per-PID files under a /proc rooted at root (overridable in
// tests). No external commands are run, keeping the privileged container's exec
// surface flat (#15).
type procReader struct {
	root string
}

func newProcReader(root string) procReader {
	if root == "" {
		root = "/proc"
	}
	return procReader{root: root}
}

func (p procReader) file(pid int, name string) string {
	return filepath.Join(p.root, strconv.Itoa(pid), name)
}
