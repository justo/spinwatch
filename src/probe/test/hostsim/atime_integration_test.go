package hostsim_test

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/drives"
	"github.com/justo/spinwatch/src/probe/internal/server"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
	"github.com/justo/spinwatch/src/probe/test/hostsim"
)

// The rig capture through nsenter, the pinned argv and the parser (#77).
func TestAtimeCollector_ThroughHostZfs(t *testing.T) {
	host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
	mounts := map[string]string{
		"/mnt/pool1/sw77on/child": "pool1/sw77on/child",
		"/mnt/pool1/sw77 space":   "pool1/sw77 space",
	}
	c := zfs.NewAtimeCollector(
		func() map[string]string { return mounts },
		func() []string { return []string{"pool1"} },
		func(string) bool { return true },
		slog.New(slog.NewTextHandler(io.Discard, nil)),
	)
	got, ok := c.Datasets()
	if !ok || len(got) != 2 {
		t.Fatalf("got %+v ok=%v, want the two mounted datasets", got, ok)
	}
	if got[1].Dataset != "pool1/sw77on/child" || got[1].AtimeInheritedFrom != "pool1/sw77on" {
		t.Errorf("child = %+v", got[1])
	}
	want := "zfs get -H -p -r -t filesystem -o name,property,value,source atime,relatime pool1"
	if !slices.Contains(host.Argv(t), want) {
		t.Errorf("argv log has no %q; got %v", want, host.Argv(t))
	}
}

// #284: on real disks the walk can miss ARC, and it spun a parked pool up.
func TestZFSAtime_ParkedPoolIsReadOnlyOnceItWakes(t *testing.T) {
	host := hostsim.Install(t, hostsim.Options{Versions: hostsim.Default()})
	t.Setenv("SPINWATCH_SYS_BLOCK", t.TempDir())
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	poolNames := func() []string { return []string{hostsim.KnownPool} }
	parked, running := replayPowerMode(t, "hgst-00-after-hdparm-y.txt", nil), replayPowerMode(t, "hgst-ff-running.txt", nil)
	sdbParked := true
	srv := server.New(server.Config{
		ATA: ataReplaying(func(device string) (drives.SGIOResult, error) {
			if sdbParked && device == "/dev/sdb" {
				return parked(device)
			}
			return running(device)
		}, 0),
		Pools: func() map[string]string {
			return map[string]string{"/dev/sda": hostsim.KnownPool, "/dev/sdb": hostsim.KnownPool}
		},
		PoolNames:  poolNames,
		PoolStatus: zfs.NewStatusReader().PoolStatusContext,
		Log:        log,
	})
	mounts := func() map[string]string { return map[string]string{"/mnt/pool1/sw77on": "pool1/sw77on"} }
	srv.SetZFSAtime(zfs.NewAtimeCollector(mounts, poolNames, srv.PoolAwake, log).Datasets)

	tick := func() int {
		get := func(path string) int {
			w := httptest.NewRecorder()
			srv.Handler().ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
			return w.Code
		}
		get("/drives")
		return get("/zfs/atime")
	}
	walks := func() int {
		n := 0
		for _, line := range host.Argv(t) {
			if strings.HasPrefix(line, "zfs get") {
				n++
			}
		}
		return n
	}
	for range 3 {
		if code := tick(); code != http.StatusServiceUnavailable {
			t.Fatalf("status = %d with a parked member, want 503", code)
		}
	}
	if n := walks(); n != 0 {
		t.Fatalf("zfs get ran %d times against a parked pool, want 0", n)
	}
	sdbParked = false
	if code := tick(); code != http.StatusOK || walks() != 1 {
		t.Errorf("status = %d after %d walks once both drives are awake, want 200 after 1", code, walks())
	}
}
