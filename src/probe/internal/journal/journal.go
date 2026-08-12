// Package journal correlates drive wakes with host-daemon activity recorded in
// the systemd journal. Some wakes never surface as a userspace file op on a
// watched mountpoint — SMART polling (smartd), TrueNAS middleware disk polling
// (middlewared), ZFS event daemon notices (zed: scrub/resilver/trim/replication),
// SMB browsing (smbd) — yet they still spin a parked drive up. journalctl is the
// one place those leave a trace.
//
// This is an on-demand sensor: unlike the continuous fanotify and txg sensors,
// it queries the journal for a wake's ±window only when the web side asks. The
// journal already indexes by time, so a windowed read is cheap and avoids
// tailing a high-volume stream.
//
// Faithful to itiligent/TrueNAS-Tricks' hdd-wake-trace.sh, which inspired this:
// a TrueNAS-aware daemon regex selects relevant lines and the probe's own PID is
// excluded so our reads don't attribute the wake to ourselves.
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
var daemonRe = regexp.MustCompile(`(?i)middlewared|zettarepl|smartd|smbd|zed|zfs|zpool|scrub|resilver|replication`)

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
type rawRecord struct {
	Realtime string          `json:"__REALTIME_TIMESTAMP"` // microseconds since epoch
	Unit     string          `json:"_SYSTEMD_UNIT"`
	Comm     string          `json:"_COMM"`
	PID      string          `json:"_PID"`
	Ident    string          `json:"SYSLOG_IDENTIFIER"`
	Message  json.RawMessage `json:"MESSAGE"`
}

// Query reads the journal between lo and hi, returning the daemon-relevant
// entries with the probe's own PID excluded. Best-effort: any failure to run or
// parse journalctl yields an error the caller can log and skip.
func Query(selfPID int, lo, hi time.Time) ([]Entry, error) {
	out, err := hostcmd.Journalctl(lo, hi)
	if err != nil {
		return nil, err
	}
	return parse(out, selfPID), nil
}

// parse turns journalctl's newline-delimited JSON into filtered entries. Pure
// (no exec), so it is unit-tested against captured output. Lines that don't
// parse are skipped rather than failing the whole batch — the journal can
// interleave records we don't model.
func parse(data []byte, selfPID int) []Entry {
	var entries []Entry
	sc := bufio.NewScanner(bytes.NewReader(data))
	// Journal messages can be long; raise the line cap well above the default 64K.
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := sc.Bytes()
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var r rawRecord
		if err := json.Unmarshal(line, &r); err != nil {
			continue
		}
		pid := atoiOr(r.PID, 0)
		if pid != 0 && pid == selfPID {
			continue // self-exclusion: don't attribute a wake to our own reads
		}
		msg := decodeMessage(r.Message)
		if !daemonRe.MatchString(r.Unit) &&
			!daemonRe.MatchString(r.Comm) &&
			!daemonRe.MatchString(r.Ident) &&
			!daemonRe.MatchString(msg) {
			continue
		}
		comm := r.Comm
		if comm == "" {
			comm = r.Ident
		}
		entries = append(entries, Entry{
			At:      realtimeToTime(r.Realtime),
			Unit:    r.Unit,
			Comm:    comm,
			PID:     pid,
			Message: msg,
		})
	}
	return entries
}

// decodeMessage handles journald's MESSAGE field, which is normally a JSON
// string but is encoded as an array of byte values when the original was not
// valid UTF-8. We only care about the textual form; binary messages decode to "".
func decodeMessage(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var b []byte
	if err := json.Unmarshal(raw, &b); err == nil {
		return string(b)
	}
	return ""
}

// realtimeToTime parses journald's __REALTIME_TIMESTAMP (microseconds since the
// Unix epoch) into a time.Time. An unparseable value yields the zero time.
func realtimeToTime(usec string) time.Time {
	n, err := strconv.ParseInt(usec, 10, 64)
	if err != nil {
		return time.Time{}
	}
	return time.UnixMicro(n)
}

func atoiOr(s string, fallback int) int {
	n, err := strconv.Atoi(s)
	if err != nil {
		return fallback
	}
	return n
}
