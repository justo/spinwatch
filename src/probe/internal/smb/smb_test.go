package smb

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", "smbstatus", name))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	return body
}

func TestParse_Capture_TwoSessions(t *testing.T) {
	for _, name := range []string{"j-two-sessions-25.04.json", "j-two-sessions-25.10.json", "j-two-sessions-27.json"} {
		t.Run(name, func(t *testing.T) {
			got, err := parse(fixture(t, name))
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			want := twoSessions[name]
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("got  %+v\nwant %+v", got, want)
			}
		})
	}
}

// remote_machine is the client's IP, not a NetBIOS name, for a client on port
// 445; the port lives only on hostname and the channel's remote_address.
var twoSessions = map[string][]Session{
	"j-two-sessions-25.04.json": {
		{SessionID: "1098484938", Username: "smbtest486", Machine: "127.0.0.1", Addresses: []string{"ipv4:127.0.0.1:51112"}},
		{SessionID: "131947435", Username: "smbtest486", Machine: "::1", Addresses: []string{"ipv6:::1:48010"}},
	},
	"j-two-sessions-25.10.json": {
		{SessionID: "213266286", Username: "smbtest239", Machine: "::1", Addresses: []string{"ipv6:::1:55464"}},
		{SessionID: "3248037226", Username: "smbtest239", Machine: "127.0.0.1", Addresses: []string{"ipv4:127.0.0.1:52578"}},
	},
	"j-two-sessions-27.json": {
		{SessionID: "1686087905", Username: "smbtest239", Machine: "127.0.0.1", Addresses: []string{"ipv4:127.0.0.1:56932"}},
		{SessionID: "4199526018", Username: "smbtest239", Machine: "::1", Addresses: []string{"ipv6:::1:58586"}},
	},
}

func TestParse_Capture_ServiceStopped(t *testing.T) {
	// A stopped cifs service still answers valid JSON with exit 0, and the
	// "locking.tdb not initialised" notice goes to stderr, which is not parsed.
	for _, name := range []string{"j-service-stopped-25.04.json", "j-service-stopped-25.10.json", "j-service-stopped-27.json"} {
		t.Run(name, func(t *testing.T) {
			got, err := parse(fixture(t, name))
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			if len(got) != 0 {
				t.Fatalf("got %+v, want no sessions", got)
			}
		})
	}
}

func TestParse_CollectsEveryChannelAddress(t *testing.T) {
	// Multichannel is off on the rig, so this one shape stays a literal.
	line := `{"sessions":{"9":{"session_id":"9","channels":{"0":{"remote_address":"ipv4:192.0.2.12:50312"},"1":{"remote_address":"ipv4:192.0.2.12:50311"},"2":{"remote_address":"ipv4:192.0.2.12:50311"}}}}}`
	got, err := parse([]byte(line))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	want := []string{"ipv4:192.0.2.12:50311", "ipv4:192.0.2.12:50312"}
	if len(got) != 1 || !reflect.DeepEqual(got[0].Addresses, want) {
		t.Fatalf("got %+v, want addresses %v", got, want)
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
	got, err := parse([]byte(`{"sessions":{"777":{"username":"guest"}}}`))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(got) != 1 || got[0].SessionID != "777" {
		t.Fatalf("expected key fallback, got %+v", got)
	}
}

func TestParse_EmptyOutputIsAnError(t *testing.T) {
	for _, input := range []string{"", "\n"} {
		if _, err := parse([]byte(input)); err == nil {
			t.Fatalf("parse(%q): expected an error", input)
		}
	}
}

func TestParse_MissingSessionsSectionIsAnError(t *testing.T) {
	// The envelope `smbstatus -j -S` printed on the 25.10 rig: tcons only.
	line := `{"timestamp": "2026-10-21T21:54:25.268541-0700", "version": "4.22.10-truenas", "smb_conf": "/etc/smb4.conf", "tcons": {}}`
	if _, err := parse([]byte(line)); err == nil {
		t.Fatal("expected an error when the sessions key is absent")
	}
}

func TestParse_GarbageIsAnError(t *testing.T) {
	// Distinct from "no sessions": an unreadable answer must not look like an
	// idle server, or a broken smbstatus silently reads as "nobody connected".
	if _, err := parse([]byte("smbstatus: command not found")); err == nil {
		t.Fatal("expected an error for non-JSON output")
	}
}
