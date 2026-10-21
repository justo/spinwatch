module github.com/justo/spinwatch/src/probe

go 1.26.10

require (
	github.com/gorilla/websocket v1.5.3
	github.com/truenas/api-client-go v0.0.0-20260826180411-ee04e36eeed1
	golang.org/x/sys v0.47.0
)

require (
	github.com/google/uuid v1.6.0 // indirect
	github.com/xdg-go/stringprep v1.0.4 // indirect
	// Floor, not a plain transitive pick: api-client-go selects v0.3.8, which
	// carries GO-2026-5970 on the SCRAM login path. Do not lower.
	golang.org/x/text v0.39.0 // indirect
)
