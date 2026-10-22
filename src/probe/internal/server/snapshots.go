package server

import (
	"net/http"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

// SetZFSSnapshots puts snapshot create/destroy batches behind GET /zfs/snapshots (#338).
func (s *Server) SetZFSSnapshots(query func(pool string, from, to time.Time) []zfs.SnapshotBatch) {
	s.snapshotsFn = query
}

func (s *Server) handleZFSSnapshots(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	wokenAtUnix, windowSeconds, ok := parseWindow(w, query)
	if !ok {
		return
	}

	batches := []zfs.SnapshotBatch{}
	if s.snapshotsFn != nil {
		from, to := windowBounds(wokenAtUnix, windowSeconds)
		if found := s.snapshotsFn(query.Get("pool"), from, to); found != nil {
			batches = found
		}
	}

	s.log.Info("zfs snapshots query", "pool", query.Get("pool"),
		"window_seconds", windowSeconds, "found", len(batches))
	writeJSON(w, batches)
}
