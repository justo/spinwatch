module github.com/justo/spinwatch/src/probe

go 1.26.11

require (
	github.com/cilium/ebpf v0.22.0
	github.com/gorilla/websocket v1.5.4-0.20240701034025-d67f41855da4
	github.com/truenas/api-client-go v0.0.0-20260826180411-ee04e36eeed1
	go.yaml.in/yaml/v3 v3.0.4
	golang.org/x/sys v0.50.0
)

require golang.org/x/net v0.63.0 // indirect

require (
	github.com/google/uuid v1.6.0 // indirect
	github.com/xdg-go/stringprep v1.0.4 // indirect
	// Floor, not a plain transitive pick: api-client-go selects v0.3.8, which
	// carries GO-2026-5970 on the SCRAM login path. Do not lower.
	golang.org/x/text v0.44.0 // indirect
)
