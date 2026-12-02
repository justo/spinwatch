package server

import (
	"context"
	"io"
	"net"
	"net/http"
	"path/filepath"
	"testing"
	"time"
)

// A request in flight when the probe is told to stop must still get its answer:
// for a remedy apply that answer is the only record of what was created (#619).
func TestServeUntilDoneWaitsForInFlightRequests(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "probe.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	started, release := make(chan struct{}), make(chan struct{})
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(started)
		<-release
		io.WriteString(w, "done")
	})}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	served := make(chan error, 1)
	go func() { served <- serveUntilDone(ctx, srv, listener) }()

	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		},
	}}
	answered := make(chan string, 1)
	go func() {
		resp, err := client.Get("http://probe/slow")
		if err != nil {
			answered <- "error: " + err.Error()
			return
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		answered <- string(body)
	}()

	<-started
	cancel()
	select {
	case err := <-served:
		t.Fatalf("returned with a request in flight (err %v)", err)
	case <-time.After(200 * time.Millisecond):
	}

	close(release)
	if got := <-answered; got != "done" {
		t.Errorf("client got %q, want the handler's answer", got)
	}
	select {
	case err := <-served:
		if err != nil {
			t.Errorf("serveUntilDone = %v, want nil", err)
		}
	case <-time.After(2 * time.Second):
		t.Error("did not return once the request finished")
	}
}
