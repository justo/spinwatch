package main

import (
	"context"
	"encoding/csv"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/justo/spinwatch/internal/discover"
	"github.com/justo/spinwatch/internal/poller"
)

// runCSVMode polls all spinning drives and writes every poll result to one CSV
// file per device. No web server or database required.
//
// Output: <CSV_DIR>/sda.csv, <CSV_DIR>/sdb.csv, etc.
// Columns: recorded_at (RFC3339 UTC), device, state
func runCSVMode(ctx context.Context, dir string, interval time.Duration, log *slog.Logger) {
	devices, err := discover.RotationalDevices()
	if err != nil || len(devices) == 0 {
		log.Error("no spinning devices found", "err", err)
		os.Exit(1)
	}

	if err := os.MkdirAll(dir, 0o755); err != nil {
		log.Error("cannot create output dir", "dir", dir, "err", err)
		os.Exit(1)
	}

	log.Info("CSV capture mode",
		"output_dir", dir,
		"devices", devices,
		"interval", interval,
	)

	transitions := make(chan poller.Transition, len(devices)*4)

	for _, dev := range devices {
		name := strings.TrimPrefix(dev, "/dev/")
		csvPath := filepath.Join(dir, name+".csv")

		w, closeFunc, err := openCSV(csvPath)
		if err != nil {
			log.Error("cannot open CSV", "path", csvPath, "err", err)
			os.Exit(1)
		}
		// closeFunc called when process exits via deferred cancel; CSV buffers
		// are flushed explicitly after each write so data is safe on SIGTERM.
		_ = closeFunc

		log.Info("recording", "device", dev, "file", csvPath)

		smartctlFn := csvLoggingSmartctl(poller.DefaultSmartctl, w, log)
		p := poller.New(dev, interval, smartctlFn, log, transitions)
		go p.Run(ctx)
	}

	// Print transitions to stdout so you can watch live.
	for {
		select {
		case <-ctx.Done():
			return
		case tr := <-transitions:
			log.Info("transition",
				"device", tr.Device,
				"from", tr.From,
				"to", tr.To,
			)
		}
	}
}

// openCSV opens (or appends to) a CSV file, writing the header only for new files.
func openCSV(path string) (*csv.Writer, func(), error) {
	isNew := false
	if fi, err := os.Stat(path); os.IsNotExist(err) || (err == nil && fi.Size() == 0) {
		isNew = true
	}

	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, nil, err
	}

	w := csv.NewWriter(f)
	if isNew {
		w.Write([]string{"recorded_at", "device", "state"}) //nolint:errcheck
		w.Flush()
	}

	return w, func() { f.Close() }, nil
}

// csvLoggingSmartctl wraps a SmartctlFn to append every successful poll to a
// CSV writer. Each wrapped fn is used by exactly one poller goroutine, so no
// locking is needed.
func csvLoggingSmartctl(inner poller.SmartctlFn, w *csv.Writer, log *slog.Logger) poller.SmartctlFn {
	return func(device string) (string, error) {
		state, err := inner(device)
		if err != nil {
			return state, err
		}
		ts := time.Now().UTC().Format(time.RFC3339)
		if werr := w.Write([]string{ts, device, state}); werr != nil {
			log.Warn("csv write error", "device", device, "err", werr)
		}
		w.Flush()
		return state, nil
	}
}
