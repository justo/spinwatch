## Commands

```bash
go test ./...
go build ./cmd
```

## Key files

| File | Purpose |
|---|---|
| `internal/drives/smartctl.go` | smartctl wrapper — State(), Inventory() |
| `internal/drives/pool.go` | blkid + zfs list — DiscoverPools(), DiscoverWatchPaths() |
| `internal/events/buffer.go` | Sliding event window (fixed-capacity circular buffer) |
| `internal/events/capture/fanotify_linux.go` | fanotify listener (CAP_SYS_ADMIN) |
| `internal/events/attribution/attribution.go` | ContainerID() via /proc/{pid}/cgroup |
| `internal/server/server.go` | HTTP API over Unix socket |

## Environment variables

| Variable | Default | Notes |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/probe.sock` | Unix socket path |
| `EVENT_BUFFER_CAPACITY` | `10000` | Circular buffer size |
| `DEVICES` | — | Optional comma-separated allowlist |
| `DEBUG_PORT` | — | Also serve full API on TCP if set |
| `API_KEY` | — | Required on TCP port (Bearer / X-API-Key); /health exempt |
| `LOG_LEVEL` | `debug` | |
