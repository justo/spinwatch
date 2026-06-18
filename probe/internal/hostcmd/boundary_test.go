package hostcmd

import (
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestNoExecOutsideHostcmd enforces the import boundary that keeps the probe
// auditable: os/exec may be imported only by this package. Every other package
// in the module must route host command execution through hostcmd, so the full
// list of binaries the privileged probe can run is visible in one file.
//
// Test files are exempt — they stub binaries on PATH to exercise the wrappers.
func TestNoExecOutsideHostcmd(t *testing.T) {
	root := moduleRoot(t)
	hostcmdDir := filepath.Join(root, "internal", "hostcmd")

	fset := token.NewFileSet()
	var violations []string

	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if name := d.Name(); name != "." && strings.HasPrefix(name, ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		if filepath.Dir(path) == hostcmdDir {
			return nil
		}

		f, perr := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
		if perr != nil {
			return perr
		}
		for _, imp := range f.Imports {
			if imp.Path.Value == `"os/exec"` {
				rel, _ := filepath.Rel(root, path)
				violations = append(violations, rel)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking module: %v", err)
	}

	if len(violations) > 0 {
		t.Errorf("os/exec must be imported only in internal/hostcmd; "+
			"route host commands through a hostcmd function instead:\n  %s",
			strings.Join(violations, "\n  "))
	}
}

// moduleRoot walks up from the test's working directory to the directory
// containing go.mod.
func moduleRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("go.mod not found above test directory")
		}
		dir = parent
	}
}
