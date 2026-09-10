package server

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

const sampleScript = `#!/usr/bin/env bash
# SAMPLER: fake sampler
# ISSUE: 271
# WAKES-DRIVES: no
# WHY: exercises the run path.
echo "sampled ok"
`

func rootWith(t *testing.T, name, body string) string {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, "pending")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	return root
}

func handler(t *testing.T, root string) http.Handler {
	t.Helper()
	return New(root, slog.New(slog.NewTextHandler(io.Discard, nil))).Handler()
}

func do(t *testing.T, h http.Handler, method, path string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(method, path, nil))
	return w
}

func decode(t *testing.T, w *httptest.ResponseRecorder, v any) {
	t.Helper()
	if err := json.NewDecoder(w.Body).Decode(v); err != nil {
		t.Fatalf("decoding %s: %v", w.Body.String(), err)
	}
}

func TestList(t *testing.T) {
	h := handler(t, rootWith(t, "fake.sh", sampleScript))

	var list []Run
	decode(t, do(t, h, http.MethodGet, "/samplers"), &list)

	if len(list) != 1 || list[0].ID != "fake" || list[0].Issue != 271 {
		t.Fatalf("got %+v", list)
	}
}

func TestRun(t *testing.T) {
	h := handler(t, rootWith(t, "fake.sh", sampleScript))

	w := do(t, h, http.MethodPost, "/samplers/fake/run")
	if w.Code != http.StatusOK {
		t.Fatalf("run = %d (%s)", w.Code, w.Body.String())
	}
	var result Run
	decode(t, w, &result)
	if result.Output != "sampled ok\n" {
		t.Errorf("output = %q", result.Output)
	}
	if result.Error != "" {
		t.Errorf("unexpected error: %s", result.Error)
	}
}

// Only a script we shipped can be named. The id never becomes a path: a
// traversal fails the pattern, and a well-formed id absent from the registry is
// a 404 before anything is executed.
func TestRun_RejectsUnknownAndTraversal(t *testing.T) {
	h := handler(t, rootWith(t, "fake.sh", sampleScript))

	for path, want := range map[string]int{
		"/samplers/nope/run":                   http.StatusNotFound,
		"/samplers/..%2f..%2fetc%2fpasswd/run": http.StatusBadRequest,
		"/samplers/Fake/run":                   http.StatusBadRequest,
	} {
		if w := do(t, h, http.MethodPost, path); w.Code != want {
			t.Errorf("POST %s = %d, want %d", path, w.Code, want)
		}
	}
}

// A GET must not run anything: the method is the difference between reading the
// queue and executing a script as root on the host.
func TestRun_IsPostOnly(t *testing.T) {
	h := handler(t, rootWith(t, "fake.sh", sampleScript))

	if w := do(t, h, http.MethodGet, "/samplers/fake/run"); w.Code != http.StatusMethodNotAllowed {
		t.Errorf("GET run = %d, want 405", w.Code)
	}
}

// "The host binary is missing" is the answer a sampler exists to produce, not a
// failure to produce one.
func TestRun_NonZeroExitStillReturnsOutput(t *testing.T) {
	body := "#!/usr/bin/env bash\n# SAMPLER: failing\n# ISSUE: 271\n# WAKES-DRIVES: no\necho 'not installed' >&2\nexit 3\n"
	h := handler(t, rootWith(t, "failing.sh", body))

	var result Run
	decode(t, do(t, h, http.MethodPost, "/samplers/failing/run"), &result)

	if result.Output != "not installed\n" {
		t.Errorf("output = %q, want the script's stderr", result.Output)
	}
}

func TestHealth(t *testing.T) {
	h := handler(t, rootWith(t, "fake.sh", sampleScript))

	if w := do(t, h, http.MethodGet, "/health"); w.Code != http.StatusOK {
		t.Errorf("health = %d", w.Code)
	}
}
