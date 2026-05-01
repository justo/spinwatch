package main

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/justo/spinwatch/internal/discover"
	"github.com/justo/spinwatch/internal/poller"
	"github.com/justo/spinwatch/internal/sidecar"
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

	// Use smartctl-sidecar if SMARTCTL_SOCKET is set; otherwise fall back to
	// invoking smartctl directly (useful for standalone / development use).
	var smartctlFnBase poller.SmartctlFn
	if sock := os.Getenv("SMARTCTL_SOCKET"); sock != "" {
		sc := sidecar.NewSmartctlClient(sock)
		smartctlFnBase = sc.SmartctlFn()
		log.Info("csv mode using smartctl-sidecar", "socket", sock)
	} else {
		smartctlFnBase = defaultSmartctl
		log.Info("csv mode using local smartctl")
	}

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

		smartctlFn := csvLoggingSmartctl(smartctlFnBase, w, log)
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

// defaultSmartctl is a local fallback for CSV mode when no smartctl-sidecar is
// configured. Uses the same logic as the old poller.DefaultSmartctl.
func defaultSmartctl(device string) (string, error) {
	cmd := exec.Command("smartctl", "-j", "-n", "standby", "-d", "sat", "-i", device)
	out, err := cmd.Output()

	exitCode := 0
	if err != nil {
		if exitErr, ok := err.(*exec.ExitError); ok {
			exitCode = exitErr.ExitCode()
			// Bit 1 (0x02) = FAILPOWER = drive in low-power mode — expected, not an error.
			if exitCode & ^2 != 0 {
				return "", fmt.Errorf("smartctl exit %d: %w", exitCode, err)
			}
		} else {
			return "", err
		}
	}

	var result struct {
		PowerMode *struct {
			Name string `json:"name"`
		} `json:"power_mode"`
	}
	if jsonErr := json.Unmarshal(out, &result); jsonErr == nil && result.PowerMode != nil && result.PowerMode.Name != "" {
		return result.PowerMode.Name, nil
	}

	if exitCode&2 != 0 {
		return "STANDBY", nil
	}
	return "ACTIVE", nil
}
