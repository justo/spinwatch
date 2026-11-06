package server

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/platform"
	"github.com/justo/spinwatch/src/probe/internal/remedies"
)

func postJSON(h http.Handler, path, body string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, path, strings.NewReader(body)))
	return w
}

const credBody = `{"host":"mynas","username":"swremedy","api_key":"1-topsecretvalue","tls_skip_verify":false,"auth_mechanism":""}`

func TestRemedyRoutes(t *testing.T) {
	if w := postJSON(buildServer(defaultOpts()).Handler(), "/remedies/action", `{}`); w.Code != http.StatusNotFound {
		t.Fatalf("no runner: %d", w.Code)
	}

	srv := buildServer(defaultOpts())
	refused := func(ctx context.Context, cfg platform.Config) (platform.Conn, error) {
		return nil, errors.New("dial failed for key " + cfg.Key.Reveal())
	}
	srv.SetRemedies(remedies.NewRunner(refused, slog.New(slog.NewTextHandler(io.Discard, nil))))
	h := srv.Handler()

	if w := postJSON(h, "/remedies/action", `{"action":"apply","extra":1}`); w.Code != http.StatusBadRequest {
		t.Fatalf("unknown field accepted: %d", w.Code)
	}

	w := postJSON(h, "/remedies/credential/validate", credBody)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"code":"unreachable"`) {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	if strings.Contains(w.Body.String(), "topsecretvalue") {
		t.Fatalf("the key came back in the response: %s", w.Body)
	}
}
