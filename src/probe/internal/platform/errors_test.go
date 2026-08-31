package platform

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	truenas "github.com/truenas/api-client-go"
)

// Unreachable and unauthenticated have opposite remedies, so the classifier is
// what keeps a NAS mid-reboot from looking like a bad key.
func TestTransportFailureClassification(t *testing.T) {
	for _, tc := range []struct {
		name  string
		err   error
		shape bool // positive evidence the socket died
		call  bool // treated as a transport failure on an established connection
	}{
		{"closed socket", &truenas.ClientError{Reason: "WebSocket connection closed", Errno: errnoECONNABORTED}, true, true},
		{"call timeout", &truenas.CallTimeoutError{}, true, true},
		{"connection refused", &truenas.ClientError{Reason: "refused", Errno: errnoECONNREFUSED}, true, true},
		{"server error reply", &truenas.ClientError{Reason: "Not authorized", Errno: 1}, false, false},
		{"missing method", &truenas.ClientError{Reason: "Method does not exist", Errno: truenas.ENoMethod}, false, false},
		{"validation error", &truenas.ValidationErrors{}, false, false},
		{"bare error", errors.New("Invalid API key"), false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := transportShape(tc.err); got != tc.shape {
				t.Errorf("transportShape = %v, want %v", got, tc.shape)
			}
			if got := transportFailure(tc.err); got != tc.call {
				t.Errorf("transportFailure = %v, want %v", got, tc.call)
			}
		})
	}
}

func TestClassify(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want error
	}{
		{"dead socket", &truenas.ClientError{Errno: errnoECONNABORTED, Reason: "closed"}, ErrUnreachable},
		{"missing method", &truenas.ClientError{Errno: truenas.ENoMethod, Reason: "Method does not exist"}, ErrUnsupported},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := classify("disk.query", tc.err)
			if !errors.Is(err, tc.want) {
				t.Fatalf("classify = %v, want %v", err, tc.want)
			}
			if !strings.Contains(err.Error(), "disk.query") {
				t.Errorf("classify dropped the method name: %v", err)
			}
		})
	}
	if err := classify("disk.query", nil); err != nil {
		t.Errorf("classify(nil) = %v", err)
	}
	// A server-side error is neither: it is a real answer, and wrapping it in a
	// reconnect sentinel would make the supervisor discard a working connection.
	other := classify("disk.query", &truenas.ClientError{Reason: "boom", Errno: 5})
	if errors.Is(other, ErrUnreachable) || errors.Is(other, ErrUnsupported) {
		t.Errorf("classify = %v, want an unwrapped server error", other)
	}
}

func TestScrub(t *testing.T) {
	if got := scrub("Key file not found: "+fakeKey, Secret(fakeKey)); strings.Contains(got, fakeKey) {
		t.Errorf("scrub left the key: %q", got)
	}
	if got := scrub("dial failed", ""); got != "dial failed" {
		t.Errorf("scrub with no key changed the message: %q", got)
	}
}

func TestSummaryListsOnlyAvailableCapabilities(t *testing.T) {
	st := Status{
		State:         StateConnected,
		KeyConfigured: true,
		Mechanism:     MechPlain,
		Capabilities: map[string]Capability{
			"disk.query":         CapAvailable,
			"app.query":          CapAvailable,
			"zfs.resource.query": CapUnavailable,
			"cronjob.query":      CapUnknown,
		},
	}
	got := st.Summary()
	want := []string{"app.query", "disk.query"}
	if len(got.Capabilities) != len(want) {
		t.Fatalf("capabilities = %v, want %v", got.Capabilities, want)
	}
	for i, name := range want {
		if got.Capabilities[i] != name {
			t.Errorf("capabilities = %v, want %v", got.Capabilities, want)
		}
	}

	// Always an array, never null: absent means "cannot report", empty means
	// "looked and found nothing", and only the second is safe to act on.
	encoded, err := json.Marshal(Status{State: StateDisabled}.Summary())
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if !strings.Contains(string(encoded), `"capabilities":[]`) {
		t.Errorf("summary = %s", encoded)
	}
}
