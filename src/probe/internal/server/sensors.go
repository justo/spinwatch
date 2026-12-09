package server

import (
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"

	"github.com/justo/spinwatch/src/probe/internal/diskstats"
	"github.com/justo/spinwatch/src/probe/internal/journal"
	"github.com/justo/spinwatch/src/probe/internal/smb"
	"github.com/justo/spinwatch/src/probe/internal/txg"
	"github.com/justo/spinwatch/src/probe/internal/zfs"
)

// The routes here answer the same question from different sensors: what
// was happening around this wake? Each returns an empty array rather than null
// when its sensor is absent, so a caller never has to distinguish the two.

// handleZFSActivity reports maintenance (scrub/resilver/trim) overlapping the
// wake window, which attributes wakes with no userspace file event behind them.
func (s *Server) handleZFSActivity(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	wokenAtUnix, windowSeconds, ok := parseWindow(w, query)
	if !ok {
		return
	}

	activity := []zfs.Activity{}
	if s.zfsActivityFn != nil {
		from, to := windowBounds(wokenAtUnix, windowSeconds)
		if sampled := s.zfsActivityFn(query.Get("pool"), from, to); sampled != nil {
			activity = sampled
		}
	}

	s.log.Debug("zfs activity query", "pool", query.Get("pool"),
		"window_seconds", windowSeconds, "found", len(activity))
	writeJSON(w, activity)
}

// handleZFSTxgs reports transaction-group syncs (dirty-data flushes)
// overlapping the wake window, which tells a write-flush wake apart from an
// external-poll wake.
func (s *Server) handleZFSTxgs(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	wokenAtUnix, windowSeconds, ok := parseWindow(w, query)
	if !ok {
		return
	}

	samples := []txg.Sample{}
	if s.txgActivityFn != nil {
		from, to := windowBounds(wokenAtUnix, windowSeconds)
		if sampled := s.txgActivityFn(query.Get("pool"), from, to); sampled != nil {
			samples = sampled
		}
	}

	s.log.Info("zfs txgs query", "pool", query.Get("pool"),
		"window_seconds", windowSeconds, "found", len(samples))
	writeJSON(w, samples)
}

// handleZFSTxgOutcomes lets core tell a sync that wrote nothing from one not
// read yet, by exact txg rather than by time window.
func (s *Server) handleZFSTxgOutcomes(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	pool := query.Get("pool")
	if pool == "" {
		http.Error(w, "missing pool", http.StatusBadRequest)
		return
	}
	var txgs []uint64
	for _, raw := range strings.Split(query.Get("txgs"), ",") {
		n, err := strconv.ParseUint(raw, 10, 64)
		if err != nil || n == 0 {
			http.Error(w, "txgs must be positive integers", http.StatusBadRequest)
			return
		}
		txgs = append(txgs, n)
	}
	if len(txgs) > txg.MaxOutcomeTxgs {
		http.Error(w, fmt.Sprintf("at most %d txgs", txg.MaxOutcomeTxgs), http.StatusBadRequest)
		return
	}
	outcomes := txg.Outcomes{Pool: pool, Written: []txg.Sample{}, Idle: []uint64{}}
	if s.txgOutcomesFn != nil {
		outcomes = s.txgOutcomesFn(pool, txgs)
	}
	writeJSON(w, outcomes)
}

// handleDiskStats reports completed I/O per device across the wake window — the
// only sensor that witnesses the platter rather than the filesystem, so an empty
// delta is positive evidence the wake came from below the VFS (#240).
func (s *Server) handleDiskStats(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	wokenAtUnix, windowSeconds, ok := parseWindow(w, query)
	if !ok {
		return
	}

	windows := []diskstats.Window{}
	if s.diskStatsFn != nil {
		from, to := windowBounds(wokenAtUnix, windowSeconds)
		if sampled := s.diskStatsFn(from, to); sampled != nil {
			windows = sampled
		}
	}

	// Core's per-minute timeline recorder would otherwise drown the per-wake query.
	level := slog.LevelInfo
	if query.Get("purpose") == "timeline" {
		level = slog.LevelDebug
	}
	s.log.Log(r.Context(), level, "diskstats query", "window_seconds", windowSeconds, "devices", len(windows))
	writeJSON(w, windows)
}

// handleJournal reports host-daemon activity in the wake window. Unlike the
// buffered sensors this queries journald on demand, so a slow or absent journal
// degrades to an empty result (logged) rather than failing the wake.
func (s *Server) handleJournal(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	wokenAtUnix, windowSeconds, ok := parseWindow(w, query)
	if !ok {
		return
	}

	found := []journal.Entry{}
	if s.journalFn != nil {
		from, to := windowBounds(wokenAtUnix, windowSeconds)
		entries, err := s.journalFn(from, to)
		if err != nil {
			s.log.Warn("journal query failed", "window_seconds", windowSeconds, "err", err)
		} else if entries != nil {
			found = entries
		}
	}

	s.log.Info("journal query", "window_seconds", windowSeconds, "found", len(found))
	writeJSON(w, found)
}

// handleSMB reports who is connected now, unwindowed: smbstatus keeps no history (#239).
// A failed sample is a 503, never []: a stopped Samba already answers with no sessions.
func (s *Server) handleSMB(w http.ResponseWriter, r *http.Request) {
	found := []smb.Session{}
	if s.smbFn != nil {
		sessions, err := s.smbFn()
		if err != nil {
			s.log.Warn("smbstatus query failed", "err", err)
			writeError(w, http.StatusServiceUnavailable, "smbstatus: "+err.Error())
			return
		}
		if sessions != nil {
			found = sessions
		}
	}

	s.log.Info("smb sessions query", "found", len(found))
	writeJSON(w, found)
}
