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
	var writerBounds []iocapture.Gap
	if query.Has("writer_from") || query.Has("writer_to") {
		writerFrom, fromErr := strconv.ParseUint(query.Get("writer_from"), 10, 53)
		writerTo, toErr := strconv.ParseUint(query.Get("writer_to"), 10, 53)
		if fromErr != nil || toErr != nil || writerFrom > writerTo {
			http.Error(w, "invalid writer_from or writer_to: expected ordered Unix milliseconds", http.StatusBadRequest)
			return
		}
		writerBounds = append(writerBounds, iocapture.Gap{FromMS: int64(writerFrom), ToMS: int64(writerTo)})
	}
	if s.ioCapture == nil {
		writeJSON(w, emptyIOFeed())
		return
	}
	writeJSON(w, s.ioCapture.Query(int64(from), int64(to), writerBounds...))
}

func (s *Server) handleIODrain(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	var since uint64
	if raw := query.Get("since_seq"); raw != "" {
		parsed, err := strconv.ParseUint(raw, 10, 53)
		if err != nil {
			http.Error(w, "invalid since_seq", http.StatusBadRequest)
			return
		}
		since = parsed
	}
	head := query.Get("head") == "true"
	if query.Has("head") && !head && query.Get("head") != "false" {
		http.Error(w, "invalid head", http.StatusBadRequest)
		return
	}
	if head && since != 0 {
		http.Error(w, "head requires an omitted or zero since_seq", http.StatusBadRequest)
		return
	}
	if s.ioCapture == nil {
		writeJSON(w, emptyIOFeed())
		return
	}
	if head {
		writeJSON(w, s.ioCapture.Prime())
		return
	}
	writeJSON(w, s.ioCapture.Drain(since))
}

// handleIOHealth is ungated: in diagnostic mode nothing captures, and the response says eBPF is off and why.
func (s *Server) handleIOHealth(w http.ResponseWriter, r *http.Request) {
	var since uint64
	if raw := r.URL.Query().Get("since"); raw != "" {
		parsed, err := strconv.ParseUint(raw, 10, 53)
		if err != nil {
			http.Error(w, "invalid since", http.StatusBadRequest)
			return
		}
		since = parsed
	}
	if s.ioCapture == nil {
		writeJSON(w, iocapture.Health{State: iocapture.StateUnavailable, Reason: "eBPF capture is not configured",
			Hooks: []iocapture.HookHealth{}, Summaries: []iocapture.DrainSummary{}})
		return
	}
	writeJSON(w, s.ioCapture.Health(since))
}

func emptyIOFeed() iocapture.Feed {
	return iocapture.Feed{Rows: []iocapture.Row{}, Gaps: []iocapture.Gap{}}
}

func (s *Server) handleEnhancedTracing(w http.ResponseWriter, r *http.Request) {
	if s.ioCapture == nil {
		http.NotFound(w, r)
		return
	}
	switch r.URL.Query().Get("enabled") {
	case "true":
		s.ioCapture.SetEnhancedTracing(true)
	case "false":
		s.ioCapture.SetEnhancedTracing(false)
	default:
		http.Error(w, "enabled must be true or false", http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
