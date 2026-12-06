package server

import (
	"maps"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

type openAPISpec struct {
	Security   []map[string][]string
	Components struct {
		Schemes map[string]struct{ Type, Scheme, In, Name string } `yaml:"securitySchemes"`
	}
	Paths map[string]yaml.Node
}

type openAPIOperation struct {
	Security   *[]map[string][]string
	Responses  map[string]yaml.Node
	Parameters []struct{ Name, In string }
}

func readOpenAPISpec(t *testing.T) (openAPISpec, map[string]openAPIOperation) {
	t.Helper()
	const specPath = "../../openapi.yaml"

	data, err := os.ReadFile(specPath)
	if err != nil {
		t.Fatal(err)
	}
	var spec openAPISpec
	if err := yaml.Unmarshal(data, &spec); err != nil {
		t.Fatalf("parse %s: %v", specPath, err)
	}

	operations := make(map[string]openAPIOperation)
	for path, item := range spec.Paths {
		if strings.HasPrefix(path, "x-") {
			continue
		}
		var fields map[string]yaml.Node
		if err := item.Decode(&fields); err != nil {
			t.Fatalf("parse %s path %s: %v", specPath, path, err)
		}
		if _, ok := fields["$ref"]; ok {
			t.Fatalf("%s: unsupported $ref path item %s", specPath, path)
		}
		for field, node := range fields {
			switch field {
			case "get", "put", "post", "delete", "options", "head", "patch", "trace":
				route := strings.ToUpper(field) + " " + path
				var operation openAPIOperation
				if err := node.Decode(&operation); err != nil {
					t.Fatalf("parse %s operation %s: %v", specPath, route, err)
				}
				operations[route] = operation
			}
		}
	}
	return spec, operations
}

func TestOpenAPIRoutes(t *testing.T) {
	_, documented := readOpenAPISpec(t)
	registered := make(map[string]bool)
	(&Server{}).registerRoutes(func(pattern string, _ func(http.ResponseWriter, *http.Request)) {
		registered[pattern] = true
	})

	for _, route := range slices.Sorted(maps.Keys(registered)) {
		if _, ok := documented[route]; !ok {
			t.Errorf("registered route %s is missing from openapi.yaml", route)
		}
	}
	for _, route := range slices.Sorted(maps.Keys(documented)) {
		if !registered[route] {
			t.Errorf("openapi.yaml documents %s, but Handler() does not register it", route)
		}
	}
}
