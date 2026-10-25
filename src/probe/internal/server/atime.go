package server

import (
	"net/http"

	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

type atimePayload struct {
	Datasets []zfs.DatasetAtime `json:"datasets"`
}

// SetZFSAtime puts per-dataset atime/relatime behind GET /zfs/atime (#77), with
// the same 404/503 contract as SetAttachments.
func (s *Server) SetZFSAtime(datasets func() ([]zfs.DatasetAtime, bool)) {
	s.atimeFn = datasets
}

func (s *Server) handleZFSAtime(w http.ResponseWriter, r *http.Request) {
	if s.atimeFn == nil {
		http.Error(w, "atime unavailable", http.StatusNotFound)
		return
	}
	datasets, ok := s.atimeFn()
	if !ok {
		http.Error(w, "atime not read yet", http.StatusServiceUnavailable)
		return
	}
	if datasets == nil {
		datasets = []zfs.DatasetAtime{}
	}
	writeJSON(w, atimePayload{Datasets: datasets})
}
