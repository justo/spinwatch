package hostcmd

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// The standard library's other ways to start a process, which need no os/exec import.
var processStarters = []string{
	"os.StartProcess", "syscall.StartProcess", "syscall.ForkExec", "syscall.Exec", "unix.Exec",
}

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

		f, perr := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if perr != nil {
			return perr
		}
		ast.Inspect(f, func(n ast.Node) bool {
			sel, ok := n.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			pkg, ok := sel.X.(*ast.Ident)
			if ok && slices.Contains(processStarters, pkg.Name+"."+sel.Sel.Name) {
				rel, _ := filepath.Rel(root, path)
				violations = append(violations, rel+" ("+pkg.Name+"."+sel.Sel.Name+")")
			}
			return true
		})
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

// SG_IO sends the drive a command with no binary in between, so the os/exec check
// cannot see it. It is allowed in one file, which can send only CHECK POWER MODE (#407).
func TestDriveIoctlOnlyInSGIO(t *testing.T) {
	root := moduleRoot(t)
	allowed := filepath.Join("internal", "drives", "sgio_linux.go")
	var violations []string
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return err
		}
		body, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		if rel != allowed && (strings.Contains(string(body), "SYS_IOCTL") || strings.Contains(string(body), "unix.Ioctl")) {
			violations = append(violations, rel)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking module: %v", err)
	}
	if len(violations) > 0 {
		t.Errorf("drive ioctls belong in %s only:\n  %s", allowed, strings.Join(violations, "\n  "))
	}
	body, err := os.ReadFile(filepath.Join(root, allowed))
	if err != nil {
		t.Fatalf("%s: %v; move this exception with the ioctl", allowed, err)
	}
	// One ioctl, one command, and no way for a caller to pass another.
	src := string(body)
	for _, pin := range []struct {
		text  string
		count int
	}{
		{"SYS_IOCTL", 1},
		{"[16]byte{", 1},
		{"[16]byte{0x85, 0x06, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xe5, 0}", 1},
		{"func checkPowerMode(device string) (SGIOResult, error)", 1},
	} {
		if got := strings.Count(src, pin.text); got != pin.count {
			t.Errorf("%s: %q appears %d times, want %d", allowed, pin.text, got, pin.count)
		}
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
