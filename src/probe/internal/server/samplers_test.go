package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// doRequest is doGet's sibling for the POST routes; server_test.go's helper
// only does GET.
func doRequest(t *testing.T, h http.Handler, method, rawURL string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(method, rawURL, nil))
	return w
}

const sampleScript = `#!/usr/bin/env bash
# SAMPLER: fake sampler
# ISSUE: 271
# WAKES-DRIVES: no
# WHY: exercises the run path.
echo "sampled ok"
`

func samplerRoot(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "pending")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "fake.sh"), []byte(sampleScript), 0o755); err != nil {
		t.Fatal(err)
	}
	return root
}

func samplerServer(t *testing.T, enabled bool) http.Handler {
	t.Helper()
	opts := defaultOpts()
	opts.SamplersEnabled = enabled
	opts.SamplerRoot = samplerRoot(t)
	return buildServer(opts).Handler()
}

// The gate is the whole security story: with SPINWATCH_SAMPLERS unset there is
// no route to reach, not a route that refuses. 404 here is the mux having no
// such pattern.
func TestSamplers_NoRoutesWhenDisabled(t *testing.T) {
	h := samplerServer(t, false)

	for _, probe := range []struct{ method, path string }{
		{http.MethodGet, "/samplers"},
		{http.MethodPost, "/samplers/fake/run"},
	} {
		w := doRequest(t, h, probe.method, probe.path)
		if w.Code != http.StatusNotFound {
			t.Errorf("%s %s = %d, want 404 when samplers are disabled", probe.method, probe.path, w.Code)
		}
	}
}

func TestSamplers_ListWhenEnabled(t *testing.T) {
	h := samplerServer(t, true)

	var list []SamplerRun
	mustDecodeJSON(t, doGet(t, h, "/samplers"), &list)
	if len(list) != 1 {
		t.Fatalf("got %d samplers, want 1", len(list))
	}
	if list[0].ID != "fake" || list[0].Issue != 271 {
		t.Errorf("sampler = %+v", list[0])
	}
}

func TestSamplers_Run(t *testing.T) {
	h := samplerServer(t, true)

	w := doRequest(t, h, http.MethodPost, "/samplers/fake/run")
	if w.Code != http.StatusOK {
		t.Fatalf("run = %d, want 200 (body %s)", w.Code, w.Body.String())
	}
	var run SamplerRun
	mustDecodeJSON(t, w, &run)
	if run.Output != "sampled ok\n" {
		t.Errorf("output = %q", run.Output)
	}
	if run.Error != "" {
		t.Errorf("unexpected error: %s", run.Error)
	}
}

// Only a script we shipped can be named. The id never becomes a path: a
// traversal attempt fails the id pattern, and a well-formed id that is not in
// the registry is a 404 before anything is executed.
func TestSamplers_RunRejectsUnknownAndTraversal(t *testing.T) {
	h := samplerServer(t, true)

	cases := map[string]int{
		"/samplers/nope/run":                   http.StatusNotFound,
		"/samplers/..%2f..%2fetc%2fpasswd/run": http.StatusBadRequest,
		"/samplers/Fake/run":                   http.StatusBadRequest,
	}
	for path, want := range cases {
		if w := doRequest(t, h, http.MethodPost, path); w.Code != want {
			t.Errorf("POST %s = %d, want %d", path, w.Code, want)
		}
	}
}

// A sampler that exits non-zero still reports: "the host binary is missing" is
// the answer, not a failure to deliver one.
func TestSamplers_NonZeroExitStillReturnsOutput(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "pending")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	body := "#!/usr/bin/env bash\n# SAMPLER: failing\n# ISSUE: 271\n# WAKES-DRIVES: no\necho 'not installed' >&2\nexit 3\n"
	if err := os.WriteFile(filepath.Join(dir, "failing.sh"), []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	opts := defaultOpts()
	opts.SamplersEnabled = true
	opts.SamplerRoot = root
	h := buildServer(opts).Handler()

	var run SamplerRun
	mustDecodeJSON(t, doRequest(t, h, http.MethodPost, "/samplers/failing/run"), &run)
	if run.Output != "not installed\n" {
		t.Errorf("output = %q, want the script's stderr", run.Output)
	}
}
