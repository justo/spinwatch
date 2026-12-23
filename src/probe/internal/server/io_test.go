package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/iocapture"
)

func TestIOFeedEndpointsWhenCaptureIsUnavailable(t *testing.T) {
	opts := defaultOpts()
	opts.IOCapture = iocapture.New(iocapture.Config{PreflightFailed: true})
	handler := buildServer(opts).Handler()
	for _, path := range []string{"/io/query?from=100&to=100", "/io/drain?since_seq=42", "/io/drain?head=true"} {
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
	if info.Capture.State != iocapture.StateUnavailable || info.Capture.Reason == "" {
		t.Errorf("unavailable capture status = %+v", info.Capture)
	}
	opts.IOCapture = iocapture.New(iocapture.Config{})
	mustDecodeJSON(t, doGet(t, buildServer(opts).Handler(), "/info"), &info)
	if info.Capture.State != iocapture.StateStarting || info.Capture.SinceMS <= 0 || info.Capture.Reason == "" {
		t.Errorf("capture waiting for discovery = %+v", info.Capture)
	}
}

func TestIOFeedEndpointsRejectInvalidBoundsAndCursor(t *testing.T) {
	handler := buildServer(defaultOpts()).Handler()
	for _, path := range []string{
		"/io/query", "/io/query?from=100&to=99", "/io/query?from=-1&to=100",
		"/io/query?from=0&to=9007199254740992", "/io/drain?since_seq=-1", "/io/drain?since_seq=abc",
		"/io/drain?head=invalid", "/io/drain?head=true&since_seq=42",
	} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		if response.Code != http.StatusBadRequest {
			t.Errorf("%s returned %d", path, response.Code)
		}
	}
}

func TestEnhancedTracingRouteReportsRequestedAndEffectiveSeparately(t *testing.T) {
	opts := defaultOpts()
	opts.IOCapture = iocapture.New(iocapture.Config{PreflightFailed: true})
	h := buildServer(opts).Handler()
	if w := doPost(t, h, "/enhanced-tracing?enabled=true"); w.Code != http.StatusNoContent {
		t.Fatalf("request status = %d", w.Code)
	}
	var info struct {
		Enhanced iocapture.EnhancedTracing `json:"enhanced_tracing"`
	}
	mustDecodeJSON(t, doGet(t, h, "/info"), &info)
	if !info.Enhanced.Requested || info.Enhanced.State != "unsupported" || info.Enhanced.SinceMS <= 0 {
		t.Fatalf("enhanced tracing info = %+v", info.Enhanced)
	}
	if w := doPost(t, h, "/enhanced-tracing?enabled=1"); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid request status = %d", w.Code)
	}
	if w := doPost(t, buildServer(defaultOpts()).Handler(), "/enhanced-tracing?enabled=true"); w.Code != http.StatusNotFound {
		t.Fatalf("missing collector status = %d", w.Code)
	}
}

func TestIOHealthServesTheCollectorAndValidatesTheCursor(t *testing.T) {
	var health iocapture.Health
	mustDecodeJSON(t, doGet(t, buildServer(defaultOpts()).Handler(), "/io/health"), &health)
	if health.State != iocapture.StateUnavailable || health.Reason == "" || health.Hooks == nil || health.Summaries == nil {
		t.Errorf("without a collector = %+v", health)
	}
	opts := defaultOpts()
	opts.IOCapture = iocapture.New(iocapture.Config{})
	handler := buildServer(opts).Handler()
	mustDecodeJSON(t, doGet(t, handler, "/io/health?since=5"), &health)
	if health.State != iocapture.StateStarting || !health.Reset || len(health.Summaries) != 0 || health.NextSeq == 0 {
		t.Errorf("collector before any drain = %+v", health)
	}
	for _, path := range []string{"/io/health?since=-1", "/io/health?since=x", "/io/health?since=9007199254740992"} {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
		if response.Code != http.StatusBadRequest {
			t.Errorf("%s returned %d", path, response.Code)
		}
	}
}
