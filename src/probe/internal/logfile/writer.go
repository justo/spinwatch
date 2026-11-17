// Package logfile provides a rotating log file writer.
package logfile

import (
	"fmt"
	"os"
	"sync"
)

// RotatingWriter is an [io.WriteCloser] that writes to path. When the file
// exceeds maxBytes the current file becomes path.1, path.1 becomes path.2, and
// so on up to maxBackups; the oldest backup is deleted and writing continues to
// a fresh path. All methods are safe for concurrent use.
type RotatingWriter struct {
	mu         sync.Mutex
	file       *os.File
	path       string
	maxBytes   int64
	maxBackups int
	size       int64
}

const logFileMode = 0o644

// Open opens or creates path for appending. maxBackups is the number of backup
// files to keep, so 3 keeps path.1, path.2 and path.3.
func Open(path string, maxBytes int64, maxBackups int) (*RotatingWriter, error) {
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, logFileMode)
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return nil, err
	}
	return &RotatingWriter{
		file:       file,
		path:       path,
		maxBytes:   maxBytes,
		maxBackups: maxBackups,
		size:       info.Size(),
	}, nil
}

// Write rotates the file when the write pushes its size past maxBytes.
func (rw *RotatingWriter) Write(data []byte) (int, error) {
	rw.mu.Lock()
	defer rw.mu.Unlock()

	written, err := rw.file.Write(data)
	rw.size += int64(written)
	if err != nil {
		return written, err
	}
	if rw.size >= rw.maxBytes {
		if err := rw.rotate(); err != nil {
			return written, err
		}
	}
	return written, nil
}

func (rw *RotatingWriter) Close() error {
	rw.mu.Lock()
	defer rw.mu.Unlock()
	return rw.file.Close()
}

// rotate shifts the backups up by one (path.2 → path.3, path.1 → path.2,
// path → path.1), drops the oldest, and opens a fresh path. The shifts are
// best-effort: a backup that does not exist yet is not an error.
func (rw *RotatingWriter) rotate() (err error) {
	if err := rw.file.Close(); err != nil {
		return fmt.Errorf("logfile rotate close: %w", err)
	}
	// A failure below must not leave rw.file closed, or every later Write fails.
	defer func() {
		if err == nil {
			return
		}
		if f, openErr := os.OpenFile(rw.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, logFileMode); openErr == nil {
			rw.file = f
		}
	}()

	_ = os.Remove(fmt.Sprintf("%s.%d", rw.path, rw.maxBackups))
	for backup := rw.maxBackups - 1; backup >= 1; backup-- {
		_ = os.Rename(
			fmt.Sprintf("%s.%d", rw.path, backup),
			fmt.Sprintf("%s.%d", rw.path, backup+1),
		)
	}
	if err := os.Rename(rw.path, rw.path+".1"); err != nil {
		return fmt.Errorf("logfile rotate rename: %w", err)
	}

	file, err := os.OpenFile(rw.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, logFileMode)
	if err != nil {
		return fmt.Errorf("logfile rotate open: %w", err)
	}
	rw.file = file
	rw.size = 0
	return nil
}
