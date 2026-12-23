package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/remedies"
)

func TestCredentialBodiesAreBoundedAndNeverEchoed(t *testing.T) {
	reached := 0
	s := buildServer(defaultOpts())
	s.SetPlatform(connectedStatus,
		func(platform.Config) error { reached++; return nil },
		func(context.Context, platform.Config) platform.Verdict { reached++; return platform.Verdict{} })
	s.SetRemedies(remedies.NewRunner(func(context.Context, platform.Config) (platform.Conn, error) {
		reached++
		return nil, errors.New("not dialled in this test")
	}, discardLog))
	h := s.Handler()

	oversized := `{"api_key":"` + testAPIKey + strings.Repeat("x", 64<<10) + `"}`
	wrongType := `{"api_key":"` + testAPIKey + `","host":7}`
	for route, body := range map[string][]string{
		"PUT /platform/credential":           {oversized, wrongType},
		"POST /platform/credential/validate": {oversized, wrongType},
		"POST /remedies/credential/validate": {oversized, wrongType},
		"POST /remedies/action": {
			`{"credential":` + oversized + `}`, `{"credential":` + wrongType + `}`,
		},
	} {
		method, path, _ := strings.Cut(route, " ")
		for _, b := range body {
			w := httptest.NewRecorder()
			h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(b)))
			if w.Code != http.StatusBadRequest {
				t.Errorf("%s with a %d-byte body: status = %d, want 400", route, len(b), w.Code)
			}
			if strings.Contains(w.Body.String(), testAPIKey) {
				t.Errorf("%s echoed the key", route)
			}
		}
	}
	if reached != 0 {
		t.Errorf("%d refused bodies reached a credential", reached)
	}
}
