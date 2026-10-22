package server

import (
	"encoding/json"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

func TestHandleZFSSnapshots(t *testing.T) {
	now := time.Now().Unix()
	srv := buildServer(defaultOpts())
	srv.SetZFSSnapshots(func(pool string, from, to time.Time) []zfs.SnapshotBatch {
		if pool != "tank" || to.Sub(from) != time.Minute {
			return nil
		}
		return []zfs.SnapshotBatch{{Pool: "tank", Op: zfs.SnapshotCreate, Dataset: "tank/media", Names: []string{"auto-1"}, Count: 3}}
	})
	w := doGet(t, srv.Handler(), "/zfs/snapshots?pool=tank&window_seconds=30&woken_at="+strconv.FormatInt(now, 10))
	if w.Code != http.StatusOK {
		t.Fatalf("status = %d", w.Code)
	}
	var got []map[string]any
	mustDecodeJSON(t, w, &got)
	if len(got) != 1 || got[0]["op"] != "create" || got[0]["count"].(float64) != 3 || got[0]["dataset"] != "tank/media" {
		t.Errorf("got %v", got)
	}
}

func TestHandleZFSSnapshots_NoStoreIsEmptyArray(t *testing.T) {
	w := doGet(t, buildServer(defaultOpts()).Handler(), "/zfs/snapshots?woken_at="+strconv.FormatInt(time.Now().Unix(), 10))
	var body json.RawMessage
	mustDecodeJSON(t, w, &body)
	if string(body) != "[]" {
		t.Errorf("got %s, want []", body)
	}
}
