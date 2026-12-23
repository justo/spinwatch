// Package journal correlates drive wakes with host-daemon activity recorded in
// the systemd journal. Some wakes never surface as a userspace file op on a
// watched mountpoint — a SMART test run by cron, TrueNAS middleware disk polling
// (middlewared), ZFS event daemon notices (zed: scrub/resilver/trim/replication),
// SMB browsing (smbd) — yet they still spin a parked drive up. journalctl is the
// one place those leave a trace.
//
// Unlike the continuous eBPF and txg sensors this one is on-demand: the
// journal already indexes by time, so querying a wake's ±window when the web
// side asks is cheaper than tailing a high-volume stream.
package journal

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/justo/spinwatch/src/probe/internal/hostcmd"
	"github.com/justo/spinwatch/src/probe/internal/secretmask"
)

// daemonRe selects journal lines from the host daemons whose activity can wake a
// parked drive. Matched case-insensitively against a line's unit, comm, syslog
// identifier, and message. Kept deliberately broad — the web side's scoring and
// the #51 provenance stages rank this evidence against eBPF and txg signals
// rather than trusting it blindly. (trim is intentionally absent: ZFS TRIM is an
// SSD operation and is never issued against the rotational drives we watch.)
// On 25.10+ a SMART test is cron's `cronjob.run` line (`\bcron`; `\b` excludes
// "Micron") and middlewared's sudo record, admitted by its unit or by the
// `midclt` it names (#228).
//
// UNVALIDATED(#278): the rest of the list is the daemon names we expected
// TrueNAS to run, never checked against a journal spanning a real wake. Too
// narrow costs the only evidence a non-file wake leaves.
var daemonRe = regexp.MustCompile(`(?i)middlewared|zettarepl|smbd|\bzed\b|zfs|zpool|scrub|resilver|replication|\bcron|midclt`)

// Entry is one journal record selected by the daemon filter.
type Entry struct {
	At      time.Time `json:"at"`
	Unit    string    `json:"unit"`    // _SYSTEMD_UNIT, e.g. "middlewared.service"
	Comm    string    `json:"comm"`    // process name, with ZED's logger helper reported as zed
	PID     int       `json:"pid"`     // _PID
	Message string    `json:"message"` // MESSAGE (empty when journald stored it as binary)
}

// rawRecord is the subset of journalctl's `--output json` fields we read. Every
// value journald emits is a string (or, for MESSAGE, occasionally a byte array),
// so timestamps and PIDs are parsed from text. Pinned by testdata/journalctl/.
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
	var entries []Entry
	// Split in memory rather than with a bufio.Scanner, whose line cap ended the whole window at one long record (#528).
	for len(data) > 0 {
		line := data
		if i := bytes.IndexByte(data, '\n'); i >= 0 {
			line, data = data[:i], data[i+1:]
		} else {
			data = nil
		}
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
		// ZED's handlers log through logger with the zed tag. On 27 most of those
		// records arrive with no unit, as the logger exits before journald reads it.
		zedLogger := comm == "logger" && record.Ident == "zed" && (record.Unit == "zfs-zed.service" || record.Unit == "")
		if comm == "" || zedLogger {
			comm = record.Ident
		}
		if comm == "sudo" || record.Ident == "sudo" {
			message = sudoMessage(message)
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

// Core identifies SMART tests by sudo.accept.runargv. The rest of the record
// can include the entire environment and additional copies of the command.
func sudoMessage(message string) string {
	body, structured := strings.CutPrefix(message, "@cee:")
	if !structured {
		// Preserve the session markers in the journal capture. Free-form
		// sudo command records have no reliable argument boundaries.
		if strings.HasPrefix(message, "pam_unix(sudo:session): session ") {
			return message
		}
		return ""
	}
	var record struct {
		Sudo struct {
			Accept struct {
				Args []string `json:"runargv"`
			} `json:"accept"`
		} `json:"sudo"`
	}
	if json.Unmarshal([]byte(body), &record) != nil || len(record.Sudo.Accept.Args) == 0 {
		return ""
	}
	record.Sudo.Accept.Args = secretmask.Argv(record.Sudo.Accept.Args)
	masked, _ := json.Marshal(record)
	return "@cee:" + string(masked)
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
