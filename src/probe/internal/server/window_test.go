package server

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
)

func TestParseWindow(t *testing.T) {
	cases := []struct {
		query      string
		ok         bool
		wantWindow int
	}{
		{"", false, 0},
		{"woken_at=notanumber", false, 0},
		{"woken_at=1000000&window_seconds=abc", false, 0},
		{"woken_at=0", true, defaultWindowSeconds},
		{"woken_at=1000000&window_seconds=0", true, defaultWindowSeconds},
		{"woken_at=1000000&window_seconds=-10", true, defaultWindowSeconds},
		{"woken_at=1000000&window_seconds=300", true, maxWindowSeconds},
		{"woken_at=1000000&window_seconds=9999", true, maxWindowSeconds},
	}
	for _, tc := range cases {
		query, _ := url.ParseQuery(tc.query)
		w := httptest.NewRecorder()
		_, window, ok := parseWindow(w, query)
		if ok != tc.ok || window != tc.wantWindow {
			t.Errorf("%q: window = %d ok = %v, want %d %v", tc.query, window, ok, tc.wantWindow, tc.ok)
		}
		if !ok && w.Code != http.StatusBadRequest {
			t.Errorf("%q: status = %d, want 400", tc.query, w.Code)
		}
	}
}
