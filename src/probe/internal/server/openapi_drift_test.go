package server

import (
	"go/ast"
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpenAPIRouteRegistration(t *testing.T) {
	files, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	positions := token.NewFileSet()
	for _, path := range files {
		if strings.HasSuffix(path, "_test.go") {
			continue
		}
		file, err := parser.ParseFile(positions, path, nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatal(err)
		}
		allowed := make(map[*ast.SelectorExpr]bool)
		ast.Inspect(file, func(node ast.Node) bool {
			switch node := node.(type) {
			case *ast.CallExpr:
				if fn, ok := node.Fun.(*ast.SelectorExpr); ok && fn.Sel.Name == "registerRoutes" && len(node.Args) == 1 {
					if arg, ok := node.Args[0].(*ast.SelectorExpr); ok && arg.Sel.Name == "HandleFunc" {
						allowed[arg] = true
					}
				}
			case *ast.SelectorExpr:
				if !allowed[node] && (node.Sel.Name == "Handle" || node.Sel.Name == "HandleFunc") {
					t.Errorf("%s: register routes in registerRoutes so the OpenAPI test can see them", positions.Position(node.Pos()))
				}
			}
			return true
		})
	}
}
