// Package logfile provides a rotating log file writer.
package logfile

import (
	"fmt"
	"io"
	"os"
	"sync"
)

// RotatingWriter is an [io.WriteCloser] that writes to path. When the file
// exceeds maxBytes the current file becomes path.1, path.1 becomes path.2,
// and so on up to maxBackups. The oldest backup is deleted. Writing then
// continues to a fresh path.
//
// All methods are safe for concurrent use.
type RotatingWriter struct {
	mu         sync.Mutex
	f          *os.File
	path       string
	maxBytes   int64
	maxBackups int
	size       int64
}

// Open opens or creates path for appending. maxBytes is the size threshold
// that triggers rotation; maxBackups is the number of backup files to keep
// (e.g. 3 keeps path.1, path.2, path.3).
func Open(path string, maxBytes int64, maxBackups int) (*RotatingWriter, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, err
	}
	return &RotatingWriter{
		f:          f,
		path:       path,
		maxBytes:   maxBytes,
		maxBackups: maxBackups,
		size:       info.Size(),
	}, nil
}

// Write implements [io.Writer]. It rotates the file if the write would push
// the size past maxBytes.
func (rw *RotatingWriter) Write(p []byte) (int, error) {
	rw.mu.Lock()
	defer rw.mu.Unlock()

	n, err := rw.f.Write(p)
	rw.size += int64(n)
	if err != nil {
		return n, err
	}
	if rw.size >= rw.maxBytes {
		if rerr := rw.rotate(); rerr != nil {
			return n, rerr
		}
	}
	return n, nil
}

// Close closes the underlying file.
func (rw *RotatingWriter) Close() error {
	rw.mu.Lock()
	defer rw.mu.Unlock()
	return rw.f.Close()
}

// rotate renames backups (path.2 → path.3, path.1 → path.2, path → path.1)
// deleting the oldest if at capacity, then opens a fresh path.
func (rw *RotatingWriter) rotate() error {
	if err := rw.f.Close(); err != nil {
		return fmt.Errorf("logfile rotate close: %w", err)
	}

	// Delete the oldest backup if it exists.
	oldest := fmt.Sprintf("%s.%d", rw.path, rw.maxBackups)
	_ = os.Remove(oldest)

	// Shift existing backups up by one.
	for i := rw.maxBackups - 1; i >= 1; i-- {
		src := fmt.Sprintf("%s.%d", rw.path, i)
		dst := fmt.Sprintf("%s.%d", rw.path, i+1)
		_ = os.Rename(src, dst)
	}

	// Rename current file to .1.
	if err := os.Rename(rw.path, rw.path+".1"); err != nil {
		return fmt.Errorf("logfile rotate rename: %w", err)
	}

	// Open a fresh file.
	f, err := os.OpenFile(rw.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return fmt.Errorf("logfile rotate open: %w", err)
	}
	rw.f = f
	rw.size = 0
	return nil
}

// NopCloser wraps w as an [io.Closer] that does nothing on Close.
// Useful when no log file is configured.
func NopCloser(w io.Writer) io.WriteCloser { return nopCloser{w} }

type nopCloser struct{ io.Writer }

func (nopCloser) Close() error { return nil }
