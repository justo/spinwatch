package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestServeUntilDoneDrainsBothListeners(t *testing.T) {
	for _, failListener := range []bool{false, true} {
		name := "cancellation"
		if failListener {
			name = "socket listener failure"
		}
		t.Run(name, func(t *testing.T) {
			socket := startDrainRequest(t, "unix", filepath.Join(t.TempDir(), "s"))
			debug := startDrainRequest(t, "tcp", "127.0.0.1:0")
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			served := make(chan error, 1)
			go func() {
				served <- serveUntilDone(ctx, []httpListener{socket.httpListener, debug.httpListener}, discardLog)
			}()
			awaitShutdownTest(t, socket.started)
			awaitShutdownTest(t, debug.started)

			var wantErr error
			first, second := socket, debug
			if failListener {
				if err := socket.listener.Close(); err != nil {
					t.Fatal(err)
				}
				wantErr = net.ErrClosed
			} else {
				cancel()
			}
			awaitShutdownTest(t, socket.shuttingDown)
			awaitShutdownTest(t, debug.shuttingDown)

			first.release()
			if err := awaitShutdownTest(t, first.response); err != nil {
				t.Fatalf("first response: %v", err)
			}
			select {
			case err := <-served:
				t.Fatalf("serveUntilDone returned with a request in flight: %v", err)
			case <-time.After(150 * time.Millisecond):
			}
			second.release()
			if err := awaitShutdownTest(t, second.response); err != nil {
				t.Fatalf("second response: %v", err)
			}
			if err := awaitShutdownTest(t, served); !errors.Is(err, wantErr) {
				t.Errorf("serveUntilDone = %v, want %v", err, wantErr)
			}
		})
	}
}

func TestServeUntilDoneSharesGraceDeadline(t *testing.T) {
	socket := startDrainRequest(t, "unix", filepath.Join(t.TempDir(), "s"))
	debug := startDrainRequest(t, "tcp", "127.0.0.1:0")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	served := make(chan error, 1)
	go func() {
		served <- serveUntilDone(ctx, []httpListener{socket.httpListener, debug.httpListener}, discardLog)
	}()
	awaitShutdownTest(t, socket.started)
	awaitShutdownTest(t, debug.started)
	start := time.Now()
	cancel()

	if err := awaitShutdownTest(t, served); err != nil {
		t.Fatalf("serveUntilDone = %v, want nil", err)
	}
	if elapsed := time.Since(start); elapsed < shutdownGrace {
		t.Errorf("serveUntilDone returned after %v, before grace of %v", elapsed, shutdownGrace)
	}
}

func TestListenAndServeKeepsSocketAfterDebugBindError(t *testing.T) {
	occupied, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer occupied.Close()
	_, port, err := net.SplitHostPort(occupied.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	srv := New(Config{APIKey: "test-key", DebugPort: port, Log: slog.New(slog.DiscardHandler)})
	socketPath := filepath.Join(t.TempDir(), "s")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	served := make(chan error, 1)
	go func() { served <- srv.ListenAndServe(ctx, socketPath) }()
	dialer := &net.Dialer{}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return dialer.DialContext(ctx, "unix", socketPath)
		},
	}
	defer transport.CloseIdleConnections()

	client := &http.Client{Transport: transport, Timeout: time.Second}
	dialDeadline := time.Now().Add(time.Second)
	for {
		response, err := client.Get("http://probe.test/health")
		if err == nil {
			response.Body.Close()
			if response.StatusCode != http.StatusOK {
				t.Fatalf("socket health = %d, want 200", response.StatusCode)
			}
			break
		}
		if time.Now().After(dialDeadline) {
			t.Fatalf("socket health was unavailable after debug bind error: %v", err)
		}
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	if err := awaitShutdownTest(t, served); err != nil {
		t.Fatalf("ListenAndServe = %v, want nil", err)
	}
	if _, err := os.Lstat(socketPath); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("socket path remains after shutdown: %v", err)
	}
}

type drainRequest struct {
	httpListener
	started      <-chan struct{}
	shuttingDown <-chan struct{}
	release      func()
	response     <-chan error
}

func startDrainRequest(t *testing.T, network, addr string) drainRequest {
	t.Helper()
	listener, err := net.Listen(network, addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	started, released, shuttingDown := make(chan struct{}), make(chan struct{}), make(chan struct{})
	release := sync.OnceFunc(func() { close(released) })
	t.Cleanup(release)
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-released
		w.WriteHeader(http.StatusNoContent)
	})}
	srv.RegisterOnShutdown(func() { close(shuttingDown) })

	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, listener.Addr().String())
		},
	}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport, Timeout: 5 * time.Second}
	response := make(chan error, 1)
	go func() {
		resp, err := client.Get("http://probe.test/slow")
		if err == nil {
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusNoContent {
				err = fmt.Errorf("unexpected response status %s", resp.Status)
			}
		}
		response <- err
	}()
	return drainRequest{httpListener{srv, listener}, started, shuttingDown, release, response}
}

func awaitShutdownTest[T any](t *testing.T, ch <-chan T) T {
	t.Helper()
	select {
	case value := <-ch:
		return value
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for shutdown test")
		var zero T
		return zero
	}
}
