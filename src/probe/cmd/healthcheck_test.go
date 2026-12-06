package main

import (
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func serveOnSocket(t *testing.T, handler http.Handler) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "probe.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: handler}
	go srv.Serve(listener) //nolint:errcheck
	t.Cleanup(func() { srv.Close() })
	return path
}

func TestCheckHealthHealthy(t *testing.T) {
	path := serveOnSocket(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/health" {
			http.NotFound(w, r)
		}
	}))
	if err := checkHealth(path, time.Second); err != nil {
		t.Fatalf("healthy socket: %v", err)
	}
}

func TestCheckHealthMissingSocket(t *testing.T) {
	if err := checkHealth(filepath.Join(t.TempDir(), "absent.sock"), time.Second); err == nil {
		t.Fatal("want an error for a socket that does not exist")
	}
}

func TestCheckHealthNon200(t *testing.T) {
	for _, status := range []int{http.StatusServiceUnavailable, http.StatusNoContent, http.StatusFound} {
		path := serveOnSocket(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
		}))
		if err := checkHealth(path, time.Second); err == nil {
			t.Errorf("status %d: want an error", status)
		}
	}
}

func TestCheckHealthTimesOut(t *testing.T) {
	release := make(chan struct{})
	path := serveOnSocket(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { <-release }))
	t.Cleanup(func() { close(release) })

	start := time.Now()
	if err := checkHealth(path, 200*time.Millisecond); err == nil {
		t.Fatal("want an error when the probe never answers")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Errorf("took %v, the timeout was not honoured", elapsed)
	}
}

func TestHealthcheckMainExitCodes(t *testing.T) {
	path := serveOnSocket(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	t.Setenv("SOCKET_PATH", path)
	if code := healthcheckMain(); code != 0 {
		t.Errorf("healthy exit code = %d, want 0", code)
	}
	t.Setenv("SOCKET_PATH", filepath.Join(t.TempDir(), "absent.sock"))
	if code := healthcheckMain(); code != 1 {
		t.Errorf("missing socket exit code = %d, want 1", code)
	}
}

func TestCheckHealthStaleSocketFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "probe.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	listener.(*net.UnixListener).SetUnlinkOnClose(false)
	listener.Close()
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("stale socket file should remain: %v", err)
	}

	start := time.Now()
	if err := checkHealth(path, 2*time.Second); err == nil {
		t.Fatal("want an error for a socket file nobody listens on")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Errorf("took %v; a refused dial should fail at once, not wait out the timeout", elapsed)
	}
}

func TestCheckHealthTimesOutOnSilentListener(t *testing.T) {
	path := filepath.Join(t.TempDir(), "probe.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	var held []net.Conn
	var mu sync.Mutex
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			held = append(held, conn)
			mu.Unlock()
		}
	}()
	t.Cleanup(func() {
		mu.Lock()
		defer mu.Unlock()
		for _, c := range held {
			c.Close()
		}
	})

	start := time.Now()
	if err := checkHealth(path, 300*time.Millisecond); err == nil {
		t.Fatal("want an error when the socket accepts but never answers")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Errorf("took %v, the timeout was not honoured", elapsed)
	}
}

func TestHealthcheckTimeoutFitsDockerfileTimeout(t *testing.T) {
	if healthcheckTimeout >= 5*time.Second {
		t.Errorf("healthcheckTimeout %v must stay under the Dockerfile HEALTHCHECK's 5s, or Docker kills the check before it reports", healthcheckTimeout)
	}
}

const mainHelperEnv = "PROBE_HEALTHCHECK_MAIN_HELPER"

func TestProbeMainHelper(t *testing.T) {
	if os.Getenv(mainHelperEnv) != "1" {
		t.Skip("subprocess helper")
	}
	os.Args = []string{"probe", "--healthcheck"}
	main()
}

func runProbeHealthcheck(t *testing.T, env ...string) (int, string, string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestProbeMainHelper$")
	cmd.Env = append(os.Environ(), append([]string{mainHelperEnv + "=1"}, env...)...)
	var stdout, stderr strings.Builder
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	code := 0
	if exitErr, ok := err.(*exec.ExitError); ok {
		code = exitErr.ExitCode()
	} else if err != nil {
		t.Fatal(err)
	}
	return code, stdout.String(), stderr.String()
}

func TestHealthcheckFlagExitsBeforeStartup(t *testing.T) {
	path := serveOnSocket(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	logDir := t.TempDir()

	code, stdout, stderr := runProbeHealthcheck(t, "SOCKET_PATH="+path, "LOG_DIR="+logDir)
	if code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr: %s", code, stderr)
	}
	if stdout != "" {
		t.Errorf("stdout = %q, want nothing: the check must not start the logger", stdout)
	}
	entries, err := os.ReadDir(logDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Errorf("LOG_DIR holds %d entries; the check opened the probe log", len(entries))
	}

	code, _, stderr = runProbeHealthcheck(t, "SOCKET_PATH="+filepath.Join(t.TempDir(), "absent.sock"))
	if code != 1 {
		t.Errorf("missing socket exit code = %d, want 1", code)
	}
	if !strings.HasPrefix(stderr, "unhealthy:") {
		t.Errorf("stderr = %q, want an unhealthy: line", stderr)
	}
}

func TestHealthcheckDefaultsSocketPath(t *testing.T) {
	if _, err := os.Stat(defaultSocketPath); err == nil {
		t.Skip("a socket exists at the default path on this machine")
	}
	code, _, stderr := runProbeHealthcheck(t, "SOCKET_PATH=")
	if code != 1 {
		t.Fatalf("exit code = %d, want 1 with nothing at the default path", code)
	}
	if !strings.Contains(stderr, defaultSocketPath) {
		t.Errorf("stderr = %q, want it to name %s", stderr, defaultSocketPath)
	}
}
