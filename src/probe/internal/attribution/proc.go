package attribution

import (
	"bytes"
	"path/filepath"
	"strconv"

	"github.com/justo/spinwatch/src/probe/internal/secretmask"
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

// maskedArgv splits a NUL-separated cmdline and masks credentials before
// anything else sees them (#608).
func maskedArgv(data []byte) []string {
	parts := bytes.Split(bytes.TrimRight(data, "\x00"), []byte{0})
	args := make([]string, 0, len(parts))
	for _, arg := range parts {
		if len(arg) > 0 {
			args = append(args, string(arg))
		}
	}
	return secretmask.Argv(args)
}
