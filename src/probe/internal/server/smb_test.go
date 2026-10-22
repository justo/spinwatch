package server

import (
	"errors"
	"net/http"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/smb"
)

func TestSMBSessions_FailedSampleIs503(t *testing.T) {
	opts := defaultOpts()
	opts.SMB = func() ([]smb.Session, error) { return nil, errors.New("exit status 1") }
	w := doGet(t, buildServer(opts).Handler(), "/smb/sessions")
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503: %s", w.Code, w.Body.String())
	}
}

func TestSMBSessions_NobodyConnectedIsEmptyArray(t *testing.T) {
	opts := defaultOpts()
	opts.SMB = func() ([]smb.Session, error) { return nil, nil }
	w := doGet(t, buildServer(opts).Handler(), "/smb/sessions")
	if w.Code != http.StatusOK || w.Body.String() != "[]\n" {
		t.Fatalf("got %d %q, want 200 []", w.Code, w.Body.String())
	}
}
