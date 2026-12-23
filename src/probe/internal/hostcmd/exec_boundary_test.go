package hostcmd

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// recordingBinary fakes name with a script that appends its argv and the variables
// these tests set. Never the whole environment: a failure would print real secrets.
func recordingBinary(t *testing.T, name string) func() string {
	t.Helper()
	record := filepath.Join(t.TempDir(), "record")
	fakeBinary(t, name, `{ echo "argv: $*"
for name in API_KEY PLATFORM_API_KEY PLATFORM_API_USER SPINWATCH_TEST_KEPT; do
	eval "[ -z \"\${$name+set}\" ]" || echo "inherited: $name"
done
} >> '`+record+"'\n")
	return func() string {
		body, err := os.ReadFile(record)
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		return string(body)
	}
}

func TestRejectedArgumentsNeverStartAProcess(t *testing.T) {
	nsenter, smartctl := recordingBinary(t, "nsenter"), recordingBinary(t, "smartctl")
	calls := map[string]func(string) error{
		"SmartctlInfo":    func(arg string) error { _, _, err := SmartctlInfo(arg); return err },
		"HdparmStandby":   func(arg string) error { _, err := HdparmStandby(arg); return err },
		"OpenSeaChestEPC": func(arg string) error { _, err := OpenSeaChestEPC(arg); return err },
		"ZpoolStatus":     func(arg string) error { _, err := ZpoolStatus(arg); return err },
		"ZfsGetAtime":     func(arg string) error { _, err := ZfsGetAtime([]string{"tank", arg}); return err },
	}
	for name, call := range calls {
		for _, arg := range []string{"", "-y", "--flag", "/dev/../etc/fictional", "tank\n-y", "/dev/sda\n"} {
			if call(arg) == nil {
				t.Errorf("%s(%q) was accepted", name, arg)
			}
		}
	}
	if _, err := ZfsGetAtime(nil); err == nil {
		t.Error("ZfsGetAtime with no pools would read every pool on the host")
	}
	if got := nsenter() + smartctl(); got != "" {
		t.Errorf("a refused argument reached a process:\n%s", got)
	}
}

func TestChildrenDoNotInheritCredentials(t *testing.T) {
	for _, name := range []string{"API_KEY", "PLATFORM_API_KEY", "PLATFORM_API_USER", "SPINWATCH_TEST_KEPT"} {
		t.Setenv(name, "fictional")
	}

	nsenter, smartctl := recordingBinary(t, "nsenter"), recordingBinary(t, "smartctl")
	if out, err := HdparmStandby("/dev/fake"); err != nil {
		t.Fatalf("HdparmStandby: %v: %s", err, out)
	}
	if _, _, err := SmartctlInfo("/dev/fake"); err != nil {
		t.Fatal(err)
	}
	for name, got := range map[string]string{"host command": nsenter(), "smartctl": smartctl()} {
		if _, inherited, _ := strings.Cut(got, "\n"); inherited != "inherited: SPINWATCH_TEST_KEPT\n" {
			t.Errorf("%s: want only the unrelated variable inherited, got\n%s", name, got)
		}
	}
	if want := "argv: --target 1 --mount -- hdparm -y /dev/fake\n"; !strings.Contains(nsenter(), want) {
		t.Errorf("nsenter ran\n%s\nwant %q", nsenter(), want)
	}
}

// A builder missing from TestArgvContract is a host command nobody reviewed.
func TestArgvContractCoversEveryBuilder(t *testing.T) {
	fset := token.NewFileSet()
	parse := func(name string) *ast.File {
		file, err := parser.ParseFile(fset, name, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		return file
	}

	called := map[string]bool{}
	for _, decl := range parse("hostcmd_test.go").Decls {
		if fn, ok := decl.(*ast.FuncDecl); ok && fn.Name.Name == "TestArgvContract" {
			ast.Inspect(fn, func(n ast.Node) bool {
				if call, ok := n.(*ast.CallExpr); ok {
					if id, ok := call.Fun.(*ast.Ident); ok {
						called[id.Name] = true
					}
				}
				return true
			})
		}
	}

	// These two assemble what the builders pass them.
	helpers := []string{"hostCommand", "newCommand"}
	builders := 0
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range files {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		for _, decl := range parse(name).Decls {
			fn, ok := decl.(*ast.FuncDecl)
			if !ok || !returnsCmd(fn) || slices.Contains(helpers, fn.Name.Name) {
				continue
			}
			builders++
			if !called[fn.Name.Name] {
				t.Errorf("%s is not pinned in TestArgvContract", fn.Name.Name)
			}
		}
	}
	if builders < 10 {
		t.Fatalf("found only %d builders; the scan no longer matches the code", builders)
	}
}

func returnsCmd(fn *ast.FuncDecl) bool {
	if fn.Type.Results == nil {
		return false
	}
	for _, result := range fn.Type.Results.List {
		if star, ok := result.Type.(*ast.StarExpr); ok {
			if sel, ok := star.X.(*ast.SelectorExpr); ok && sel.Sel.Name == "Cmd" {
				return true
			}
		}
	}
	return false
}
