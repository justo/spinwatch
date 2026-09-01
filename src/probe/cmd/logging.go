package main

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/justo/spinwatch/src/probe/internal/logfile"
	"github.com/justo/spinwatch/src/probe/internal/logthrottle"
	"github.com/justo/spinwatch/src/probe/internal/server"
)

const (
	logFileMaxBytes = 5 << 20
	logFileBackups  = 3
)

// newLogger returns the logger, a closer for its sinks, and the LevelVar
// backing the handler's level — POST /loglevel adjusts that at runtime, and
// LOG_LEVEL only sets its initial value.
//
// The JSON handler is wrapped in a throttling handler that collapses bursts of
// identical records into one line plus a "(suppressed N)" rollup, a safety net
// so no hot loop can flood the log.
func newLogger(logDir string) (*slog.Logger, io.Closer, *slog.LevelVar) {
	level := new(slog.LevelVar) // defaults to LevelInfo
	if configured, known := server.ParseLevel(os.Getenv("LOG_LEVEL")); known {
		level.Set(configured)
	}
	handlerOpts := &slog.HandlerOptions{Level: level}
	window := throttleWindow()

	build := func(w io.Writer) (*slog.Logger, io.Closer) {
		handler := logthrottle.New(slog.NewJSONHandler(w, handlerOpts), window)
		return slog.New(handler), handlerCloser(handler)
	}

	if logDir == "" {
		logger, closer := build(os.Stdout)
		return logger, closer, level
	}

	logPath := filepath.Join(logDir, "probe.log")
	rotating, err := logfile.Open(logPath, logFileMaxBytes, logFileBackups)
	if err != nil {
		logger, closer := build(os.Stdout)
		logger.Warn("probe log file unavailable, logging to stdout only", "path", logPath, "err", err)
		return logger, closer, level
	}

	logger, closer := build(io.MultiWriter(os.Stdout, rotating))
	return logger, multiCloser{closer, rotating}, level
}

// handlerCloser closes the handler if it exposes Close — the throttle handler
// does, to stop its sweeper.
func handlerCloser(handler slog.Handler) io.Closer {
	if closer, ok := handler.(io.Closer); ok {
		return closer
	}
	return io.NopCloser(nil)
}

// multiCloser closes several closers, returning the first error.
type multiCloser []io.Closer

func (m multiCloser) Close() error {
	var first error
	for _, closer := range m {
		if err := closer.Close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}
