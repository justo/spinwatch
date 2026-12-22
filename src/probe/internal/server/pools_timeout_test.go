package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

func TestHandlePools_ReturnsHealthyPeerWhenAReadIsCancelled(t *testing.T) {
	opts := defaultOpts()
	opts.PoolNames = func() []string { return []string{"tank", "pool2"} }
	slowStarted := make(chan struct{})
	peerRead := make(chan struct{})
	opts.PoolStatus = func(ctx context.Context, pool string) (zfs.PoolStatus, error) {
		if pool == "tank" {
			close(slowStarted)
			<-ctx.Done()
			return zfs.PoolStatus{}, ctx.Err()
		}
		<-slowStarted
		close(peerRead)
		return zfs.PoolStatus{Name: pool, Health: "ONLINE", Vdevs: []zfs.Vdev{}}, nil
	}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	request := httptest.NewRequestWithContext(ctx, http.MethodGet, "/pools", nil)
	response := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		buildServer(opts).Handler().ServeHTTP(response, request)
		close(done)
	}()

	select {
	case <-peerRead:
	case <-time.After(2 * time.Second):
		t.Fatal("healthy pool was blocked by the slow pool")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("cancelled pool read held the HTTP response open")
	}

	var pools []Pool
	mustDecodeJSON(t, response, &pools)
	if len(pools) != 2 || pools[0].Name != "tank" || !pools[0].Unreadable ||
		pools[1].Name != "pool2" ||
		pools[1].Unreadable || pools[1].Health != "ONLINE" {
		t.Fatalf("got %+v, want tank unreadable and pool2 ONLINE", pools)
	}
}
