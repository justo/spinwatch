package server

import (
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"github.com/justo/spinwatch/src/probe/internal/preflight"
)

func TestOpenAPIListenerContract(t *testing.T) {
	spec, operations := readOpenAPISpec(t)
	cfg := defaultOpts()
	cfg.DebugPort, cfg.APIKey = "0", "test-key"
	s := New(cfg)
	s.SetPreflight(preflight.Report{OK: false})
	socket := s.Handler()
	tcp := s.newDebugServer().Handler

	for route, operation := range operations {
		t.Run(route, func(t *testing.T) {
			method, path, _ := strings.Cut(route, " ")
			target := path
			if route == "GET /diskstats/query" {
				target += "?woken_at=1000000"
			}
			request := httptest.NewRequest(method, target, nil)
			socketResponse := httptest.NewRecorder()
			socket.ServeHTTP(socketResponse, request)
			if request.Pattern != route || socketResponse.Code == http.StatusUnauthorized {
				t.Fatalf("socket returned %d with route pattern %q", socketResponse.Code, request.Pattern)
			}
			if _, ok := operation.Responses[strconv.Itoa(socketResponse.Code)]; !ok {
				t.Errorf("socket returned %d in diagnostic mode, absent from openapi.yaml", socketResponse.Code)
			}
			if route == "GET /diskstats/query" && (socketResponse.Code != http.StatusOK ||
				socketResponse.Header().Get("Content-Type") != "application/json") {
				t.Errorf("diskstats in diagnostic mode returned %d %s, want 200 application/json",
					socketResponse.Code, socketResponse.Header().Get("Content-Type"))
			}

			tcpStatus := func(header, value string) int {
				req := httptest.NewRequest(method, target, nil)
				if header != "" {
					req.Header.Set(header, value)
				}
				response := httptest.NewRecorder()
				tcp.ServeHTTP(response, req)
				return response.Code
			}
			security := spec.Security
			if operation.Security != nil {
				security = *operation.Security
			}
			if path == "/health" {
				if status := tcpStatus("", ""); len(security) != 0 || status != http.StatusOK {
					t.Errorf("public /health security=%v, TCP status=%d", security, status)
				}
				return
			}
			if status := tcpStatus("", ""); len(security) != 2 || status != http.StatusUnauthorized {
				t.Fatalf("expected two alternative credentials and TCP 401, got security=%v, status=%d", security, status)
			}

			headers := make(map[string]string)
			for _, alternative := range security {
				if len(alternative) != 1 {
					t.Fatalf("expected one scheme per alternative, got %v", alternative)
				}
				for name := range alternative {
					scheme := spec.Components.Schemes[name]
					switch {
					case scheme.Type == "http" && scheme.Scheme == "bearer":
						headers["Authorization"] = "Bearer " + cfg.APIKey
					case scheme.Type == "apiKey" && scheme.In == "header" && strings.EqualFold(scheme.Name, "X-API-Key"):
						headers["X-API-Key"] = cfg.APIKey
					default:
						t.Fatalf("unsupported security scheme %q", name)
					}
				}
			}
			if len(headers) != 2 {
				t.Fatalf("expected Bearer and X-API-Key alternatives, got %v", security)
			}
			for header, value := range headers {
				if got := tcpStatus(header, value); got != socketResponse.Code {
					t.Errorf("TCP with %s returned %d, socket returned %d", header, got, socketResponse.Code)
				}
			}
		})
	}
}

func TestOpenAPIDiskStatsTimelineParameter(t *testing.T) {
	_, operations := readOpenAPISpec(t)
	for _, parameter := range operations["GET /diskstats/query"].Parameters {
		if parameter.Name == "purpose" && parameter.In == "query" {
			return
		}
	}
	t.Error("GET /diskstats/query accepts purpose=timeline from core, absent from the query parameters in openapi.yaml")
}
