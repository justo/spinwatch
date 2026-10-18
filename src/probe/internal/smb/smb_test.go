package smb

import "testing"

// Shaped from truenas/samba TS-25.10.5 source3/utils/status_json.c, not from a
// live capture — see the Key files row. Sessions and channels are objects keyed
// by id, which is the structural claim these tests exist to pin.
const sample = `{
  "timestamp": "2026-09-18T05:00:00.000000+0000",
  "version": "4.21.4",
  "smb_conf": "/etc/smb4.conf",
  "sessions": {
    "3819052890": {
      "session_id": "3819052890",
      "uid": 3000,
      "gid": 3000,
      "username": "guest",
      "groupname": "users",
      "remote_machine": "listening-post",
      "hostname": "ipv4:192.0.2.11:49702",
      "session_dialect": "SMB3_11",
      "channels": {
        "0": { "channel_id": "0", "creation_time": "...", "remote_address": "ipv4:192.0.2.11:49702" }
      }
    },
    "1174405120": {
      "session_id": "1174405120",
      "uid": 3001,
      "gid": 3000,
      "username": "backup",
      "groupname": "users",
      "remote_machine": "vault",
      "hostname": "ipv4:192.0.2.12:50311",
      "channels": {
        "0": { "channel_id": "0", "remote_address": "ipv4:192.0.2.12:50311" },
        "1": { "channel_id": "1", "remote_address": "ipv4:192.0.2.12:50312" }
      }
    }
  },
  "tcons": { "1234": { "machine": "listening-post", "connected_at": "..." } },
  "open_files": {}
}`

func TestParse_FlattensSessionsKeyedByID(t *testing.T) {
	got, err := parse([]byte(sample))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("got %d sessions, want 2: %+v", len(got), got)
	}

	// Sorted by session id, so "1174405120" precedes "3819052890".
	if got[0].SessionID != "1174405120" || got[1].SessionID != "3819052890" {
		t.Fatalf("sessions not sorted by id: %+v", got)
	}
	if got[1].Username != "guest" || got[1].Machine != "listening-post" {
		t.Errorf("unexpected identity fields: %+v", got[1])
	}
}

func TestParse_CollectsEveryChannelAddress(t *testing.T) {
	got, err := parse([]byte(sample))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	// The address lives on the channel, not on the session — a multichannel
	// client has one session and several endpoints (#183).
	multi := got[0]
	if len(multi.Addresses) != 2 {
		t.Fatalf("got %d addresses, want 2: %+v", len(multi.Addresses), multi)
	}
	if multi.Addresses[0] != "ipv4:192.0.2.12:50311" {
		t.Errorf("addresses not sorted: %+v", multi.Addresses)
	}
}

func TestParse_MachineFallsBackToHostname(t *testing.T) {
	line := `{"sessions":{"1":{"session_id":"1","username":"guest","remote_machine":"","hostname":"ipv4:192.0.2.9:445"}}}`
	got, err := parse([]byte(line))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(got) != 1 || got[0].Machine != "ipv4:192.0.2.9:445" {
		t.Fatalf("expected hostname fallback, got %+v", got)
	}
}

func TestParse_SessionIDFallsBackToMapKey(t *testing.T) {
	line := `{"sessions":{"777":{"username":"guest"}}}`
	got, err := parse([]byte(line))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(got) != 1 || got[0].SessionID != "777" {
		t.Fatalf("expected key fallback, got %+v", got)
	}
}

func TestParse_NoSessionsIsNotAnError(t *testing.T) {
	// Samba running with nobody connected, and Samba not running at all.
	for _, input := range []string{`{"sessions":{},"tcons":{},"open_files":{}}`, ``} {
		got, err := parse([]byte(input))
		if err != nil {
			t.Fatalf("parse(%q): %v", input, err)
		}
		if len(got) != 0 {
			t.Errorf("parse(%q) = %+v, want none", input, got)
		}
	}
}

func TestParse_GarbageIsAnError(t *testing.T) {
	// Distinct from "no sessions": an unreadable answer must not look like an
	// idle server, or a broken smbstatus silently reads as "nobody connected".
	if _, err := parse([]byte("smbstatus: command not found")); err == nil {
		t.Fatal("expected an error for non-JSON output")
	}
}
