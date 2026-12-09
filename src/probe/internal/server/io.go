package server

import (
	"net/http"
	"strconv"

	"github.com/justo/spinwatch/src/probe/internal/iocapture"
)

func (s *Server) handleIOQuery(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	from, fromErr := strconv.ParseUint(query.Get("from"), 10, 53)
	to, toErr := strconv.ParseUint(query.Get("to"), 10, 53)
	if fromErr != nil || toErr != nil || from > to {
		http.Error(w, "invalid from or to: expected ordered Unix milliseconds", http.StatusBadRequest)
		return
	}
	if s.ioCapture == nil {
		writeJSON(w, emptyIOFeed())
		return
	}
	writeJSON(w, s.ioCapture.Query(int64(from), int64(to)))
}

func (s *Server) handleIODrain(w http.ResponseWriter, r *http.Request) {
	var since uint64
	if raw := r.URL.Query().Get("since_seq"); raw != "" {
		parsed, err := strconv.ParseUint(raw, 10, 53)
		if err != nil {
			http.Error(w, "invalid since_seq", http.StatusBadRequest)
			return
		}
		since = parsed
	}
	if s.ioCapture == nil {
		writeJSON(w, emptyIOFeed())
		return
	}
	writeJSON(w, s.ioCapture.Drain(since))
}

func emptyIOFeed() iocapture.Feed {
	return iocapture.Feed{Rows: []iocapture.Row{}, Gaps: []iocapture.Gap{}}
}
