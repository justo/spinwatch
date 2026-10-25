package server

import (
	"net/http"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

func TestHandleZFSAtime_ServesDatasets(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetZFSAtime(func() ([]zfs.DatasetAtime, bool) {
		return []zfs.DatasetAtime{{
			Dataset: "tank/media", Atime: "on", AtimeSource: "inherited", AtimeInheritedFrom: "tank",
			Relatime: "off", RelatimeSource: "local",
		}}, true
	})
	var body atimePayload
	mustDecodeJSON(t, doGet(t, srv.Handler(), "/zfs/atime"), &body)
	if len(body.Datasets) != 1 || body.Datasets[0].AtimeInheritedFrom != "tank" {
		t.Fatalf("datasets = %+v", body.Datasets)
	}
}

func TestHandleZFSAtime_NoCollectorIs404(t *testing.T) {
	if w := doGet(t, buildServer(defaultOpts()).Handler(), "/zfs/atime"); w.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404", w.Code)
	}
}

func TestHandleZFSAtime_UnreadIs503(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetZFSAtime(func() ([]zfs.DatasetAtime, bool) { return nil, false })
	if w := doGet(t, srv.Handler(), "/zfs/atime"); w.Code != http.StatusServiceUnavailable {
		t.Errorf("status = %d, want 503", w.Code)
	}
}

func TestHandleZFSAtime_EmptyIsAList(t *testing.T) {
	srv := buildServer(defaultOpts())
	srv.SetZFSAtime(func() ([]zfs.DatasetAtime, bool) { return nil, true })
	var body map[string][]zfs.DatasetAtime
	mustDecodeJSON(t, doGet(t, srv.Handler(), "/zfs/atime"), &body)
	if ds, ok := body["datasets"]; !ok || ds == nil {
		t.Errorf("datasets = %v, want []", body)
	}
}
