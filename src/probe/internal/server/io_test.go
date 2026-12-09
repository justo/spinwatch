package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/iocapture"
)

func TestIOFeedEndpointsWhenCaptureIsDisabled(t *testing.T) {
	opts := defaultOpts()
	opts.IOCapture = iocapture.New(iocapture.Config{})
	handler := buildServer(opts).Handler()
	for _, path := range []string{"/io/query?from=100&to=100", "/io/drain?since_seq=42"} {
		var feed iocapture.Feed
		mustDecodeJSON(t, doGet(t, handler, path), &feed)
		if feed.Rows == nil || feed.Gaps == nil || len(feed.Rows) != 0 || len(feed.Gaps) != 0 ||
			feed.FromMS != 0 || feed.ThroughMS != 0 || feed.NextSeq != 0 {
			t.Errorf("%s returned %+v", path, feed)
		}
	}
	var info struct {
		Capture iocapture.Status
	}
	mustDecodeJSON(t, doGet(t, handler, "/info"), &info)
	if info.Capture.Backend != "fanotify" || info.Capture.Available || info.Capture.Reason == "" {
		t.Errorf("disabled capture status = %+v", info.Capture)
	}
}

func TestIOFeedEndpointsRejectInvalidBoundsAndCursor(t *testing.T) {
	handler := buildServer(defaultOpts()).Handler()
	for _, path := range []string{
		"/io/query", "/io/query?from=100&to=99", "/io/query?from=-1&to=100",
		"/io/query?from=0&to=9007199254740992", "/io/drain?since_seq=-1", "/io/drain?since_seq=abc",
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		if response.Code != http.StatusBadRequest {
			t.Errorf("%s returned %d", path, response.Code)
		}
	}
}
