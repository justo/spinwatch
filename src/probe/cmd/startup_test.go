package main

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/iocapture"
)

func TestDiagnosticStartup(t *testing.T) {
	const helper = "PROBE_DIAGNOSTIC_STARTUP_HELPER"
	if os.Getenv(helper) == "1" {
		os.Exit(runProbe())
	}

	dir := t.TempDir()
	socket := filepath.Join(dir, "probe.sock")
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestDiagnosticStartup$")
	cmd.Dir = dir
	// No host tools, credentials or debug port. A relative socket keeps the staging path short.
	cmd.Env = []string{helper + "=1", "PATH=" + dir, "SOCKET_PATH=probe.sock", "LOG_DIR=."}
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if cmd.ProcessState == nil {
			cancel()
			cmd.Wait()
		}
	}()

	for {
		if err := checkHealth(socket, time.Second); err == nil {
			break
		} else if ctx.Err() != nil {
			t.Fatalf("probe never became live: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	info, err := os.Stat(socket)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Errorf("socket permissions = %o", info.Mode().Perm())
	}

	client := &http.Client{Timeout: time.Second, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
		DisableKeepAlives: true,
	}}
	for path, status := range map[string]int{"/io/health": 200, "/io/drain": 503, "/drives": 503} {
		resp, err := client.Get("http://probe" + path)
		if err != nil {
			t.Fatal(err)
		}
		var body struct{ State, Reason, Error string }
		err = json.NewDecoder(resp.Body).Decode(&body)
		resp.Body.Close()
		if err != nil || resp.StatusCode != status {
			t.Fatalf("%s: status %d, JSON error %v", path, resp.StatusCode, err)
		}
		if status == 200 {
			if body.State != string(iocapture.StateUnavailable) || body.Reason == "" {
				t.Errorf("capture during failed preflight: %+v", body)
			}
		} else if body.Error != "unmet dependencies" {
			t.Errorf("%s: %+v", path, body)
		}
	}
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
}
