// Package journal correlates drive wakes with host-daemon activity recorded in
// the systemd journal. Some wakes never surface as a userspace file op on a
// watched mountpoint — SMART polling (smartd), TrueNAS middleware disk polling
// (middlewared), ZFS event daemon notices (zed: scrub/resilver/trim/replication),
// SMB browsing (smbd) — yet they still spin a parked drive up. journalctl is the
// one place those leave a trace.
//
// Unlike the continuous fanotify and txg sensors this one is on-demand: the
// journal already indexes by time, so querying a wake's ±window when the web
// side asks is cheaper than tailing a high-volume stream.
package journal

import (
	"bufio"
	"bytes"
	"encoding/json"
	"regexp"
	"strconv"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
)

// daemonRe selects journal lines from the host daemons whose activity can wake a
// parked drive. Matched case-insensitively against a line's unit, comm, syslog
// identifier, and message. Kept deliberately broad — the web side's scoring and
// the #51 provenance stages rank this evidence against fanotify and txg signals
// rather than trusting it blindly. (trim is intentionally absent: ZFS TRIM is an
// SSD operation and is never issued against the rotational drives we watch.)
// cron/midclt is the 25.04+ SMART-test shape (#228); `\b` excludes "Micron".
//
// UNVALIDATED(#278): the rest of the list is the daemon names we expected
// TrueNAS to run, never checked against a journal spanning a real wake. Too
// narrow costs the only evidence a non-file wake leaves.
var daemonRe = regexp.MustCompile(`(?i)middlewared|zettarepl|smartd|smbd|zed|zfs|zpool|scrub|resilver|replication|\bcron|midclt`)

// Entry is one journal record selected by the daemon filter.
type Entry struct {
	At      time.Time `json:"at"`
	Unit    string    `json:"unit"`    // _SYSTEMD_UNIT, e.g. "smartd.service"
	Comm    string    `json:"comm"`    // _COMM, the process name
	PID     int       `json:"pid"`     // _PID
	Message string    `json:"message"` // MESSAGE (empty when journald stored it as binary)
}

// rawRecord is the subset of journalctl's `--output json` fields we read. Every
// value journald emits is a string (or, for MESSAGE, occasionally a byte array),
// so timestamps and PIDs are parsed from text.
//
// UNVALIDATED(#278): field names and the microsecond __REALTIME_TIMESTAMP are
// from systemd docs, not from a captured window. Unknown keys decode to zero
// values and the record is then filtered out — a quiet window and a
// misunderstood format are indistinguishable.
type rawRecord struct {
	Realtime string          `json:"__REALTIME_TIMESTAMP"` // microseconds since epoch
	Unit     string          `json:"_SYSTEMD_UNIT"`
	Comm     string          `json:"_COMM"`
	PID      string          `json:"_PID"`
	Ident    string          `json:"SYSLOG_IDENTIFIER"`
	Message  json.RawMessage `json:"MESSAGE"`
}

// Query returns the daemon-relevant entries in the window, excluding the
// probe's own PID so our reads are never blamed for the wake.
func Query(selfPID int, from, to time.Time) ([]Entry, error) {
	out, err := hostcmd.Journalctl(from, to)
	if err != nil {
		return nil, err
	}
	return parse(out, selfPID), nil
}

// parse turns journalctl's newline-delimited JSON into filtered entries. A line
// that does not parse is skipped rather than failing the whole batch — the
// journal interleaves records this does not model.
func parse(data []byte, selfPID int) []Entry {
	const maxLineBytes = 4 * 1024 * 1024 // journal messages far exceed the 64K default

	var entries []Entry
	scanner := bufio.NewScanner(bytes.NewReader(data))
	scanner.Buffer(make([]byte, 0, 64*1024), maxLineBytes)
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var record rawRecord
		if err := json.Unmarshal(line, &record); err != nil {
			continue
		}
		pid := atoiOr(record.PID, 0)
		if pid != 0 && pid == selfPID {
			continue
		}
		message := decodeMessage(record.Message)
		if !daemonRe.MatchString(record.Unit) &&
			!daemonRe.MatchString(record.Comm) &&
			!daemonRe.MatchString(record.Ident) &&
			!daemonRe.MatchString(message) {
			continue
		}
		comm := record.Comm
		if comm == "" {
			comm = record.Ident
		}
		entries = append(entries, Entry{
			At:      realtimeToTime(record.Realtime),
			Unit:    record.Unit,
			Comm:    comm,
			PID:     pid,
			Message: message,
		})
	}
	return entries
}

// decodeMessage handles journald encoding MESSAGE as an array of byte values
// when the original was not valid UTF-8. Only the textual form matters here, so
// a binary message decodes to "".
func decodeMessage(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var text string
	if err := json.Unmarshal(raw, &text); err == nil {
		return text
	}
	var rawBytes []byte
	if err := json.Unmarshal(raw, &rawBytes); err == nil {
		return string(rawBytes)
	}
	return ""
}

// realtimeToTime parses __REALTIME_TIMESTAMP, microseconds since the Unix
// epoch. An unparseable value yields the zero time.
func realtimeToTime(usec string) time.Time {
	micros, err := strconv.ParseInt(usec, 10, 64)
	if err != nil {
		return time.Time{}
	}
	return time.UnixMicro(micros)
}

func atoiOr(raw string, fallback int) int {
	value, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return value
}
