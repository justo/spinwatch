package remedies

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Only the server and main may reach the write module, and only main may hand
// it a session opener: no other package can come by a write-capable connection.
func TestBoundary(t *testing.T) {
	root := filepath.Join("..", "..")
	importers, openers := []string{}, []string{}
	filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		src, _ := os.ReadFile(path)
		if strings.Contains(string(src), `"github.com/justo/spinwatch/src/probe/internal/remedies"`) {
			importers = append(importers, rel)
		}
		if strings.Contains(string(src), ".OpenSession") {
			openers = append(openers, rel)
		}
		return nil
	})
	if strings.Join(importers, ",") != "cmd/main.go,internal/server/remedies.go,internal/server/server.go" {
		t.Errorf("importers of internal/remedies: %v", importers)
	}
	if strings.Join(openers, ",") != "cmd/main.go" {
		t.Errorf("callers of OpenSession: %v", openers)
	}
}
