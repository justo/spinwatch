package hostsim_test

import (
	"io"
	"log/slog"
	"slices"
	"testing"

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
		func() []string { return []string{"pool1", "pool2"} },
		slog.New(slog.NewTextHandler(io.Discard, nil)),
	)
	got, ok := c.Datasets()
	if !ok || len(got) != 2 {
		t.Fatalf("got %+v ok=%v, want the two mounted datasets", got, ok)
	}
	if got[1].Dataset != "pool1/sw77on/child" || got[1].AtimeInheritedFrom != "pool1/sw77on" {
		t.Errorf("child = %+v", got[1])
	}
	want := "zfs get -H -p -r -t filesystem -o name,property,value,source atime,relatime pool1 pool2"
	if !slices.Contains(host.Argv(t), want) {
		t.Errorf("argv log has no %q; got %v", want, host.Argv(t))
	}
}
