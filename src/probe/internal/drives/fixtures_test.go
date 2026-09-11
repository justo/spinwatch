package drives

import (
	"os"
	"path/filepath"
	"testing"
)

// hostFixture reads one host-output fixture from test/hostsim/testdata. The
// fixtures live there rather than in a per-package testdata/ so that hostsim
// replays the same bytes these tests parse — a stub and a unit test that
// disagree about the shape is how #270 stayed green while parsing nothing.
//
// Provenance is per directory and stated in its README: only `epc/` is
// captured. Everything else is reconstructed and proves internal consistency,
// not correctness — see the UNVALIDATED markers on the parsers below.
func hostFixture(t *testing.T, dir, name string) []byte {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("..", "..", "test", "hostsim", "testdata", dir, name))
	if err != nil {
		t.Fatalf("reading fixture %s/%s: %v", dir, name, err)
	}
	return body
}
