# CLAUDE.md

## Commands

### Sidecar (Go)
```bash
cd sidecar
go test ./...
go build ./cmd
```

### Daemon (Go)
```bash
cd daemon
go test ./...
go test ./internal/poller/...
go build ./cmd/spinwatchd
```

### Web (Bun + Hono)
```bash
cd web
bun test
bun run src/index.ts   # needs DB_PATH env
```

### Frontend (Vite + React)
```bash
cd frontend
bun run vitest run
bun run dev            # proxies /api to localhost:3000
bun run build          # → dist/
```

### Docker
```bash
docker compose up -d
docker compose -f docker-compose.yml -f docker-compose.build.yml build
```

## Architecture

Two containers:

```
sidecar  (privileged)   CAP_SYS_ADMIN + CAP_SYS_RAWIO + pid:host + /dev + /mnt
app      (unprivileged)  daemon poll loop + SQLite + REST/SSE + frontend
```

- `sidecar` exposes `GET /drives`, `POST /events/query`, `GET /health` over `/run/spinwatch/sidecar.sock`
- `daemon` polls sidecar, detects state transitions, POSTs to `web`
- `web` owns SQLite, serves browser API + SSE + frontend static files

See `docs/REQUIREMENTS.md` for the full API spec.

## Key files

| File | Purpose |
|---|---|
| `sidecar/internal/drives/smartctl.go` | smartctl wrapper — State(), Inventory() |
| `sidecar/internal/drives/pool.go` | blkid + zfs list — DiscoverPools(), DiscoverWatchPaths() |
| `sidecar/internal/events/buffer.go` | Sliding event window (fixed-capacity circular buffer) |
| `sidecar/internal/events/capture/fanotify_linux.go` | fanotify listener (CAP_SYS_ADMIN) |
| `sidecar/internal/events/attribution/attribution.go` | ContainerID() via /proc/{pid}/cgroup |
| `sidecar/internal/server/server.go` | HTTP API over Unix socket |
| `daemon/internal/sidecar/sidecar.go` | Sidecar HTTP client (needs refactor — still uses old two-socket model) |
| `daemon/internal/poller/poller.go` | State machine — standby/active transitions |
| `daemon/internal/ingest/client.go` | HTTP client for /ingest/* endpoints |
| `web/src/db/index.ts` | SQLite helpers — openMemoryDb() for tests, openDb() for prod |
| `web/src/routes/ingest.ts` | Daemon-facing ingest endpoints |
| `web/src/routes/api.ts` | Browser-facing REST + SSE |
| `schema/schema.sql` | DB schema — disks keyed by serial, pool_memberships time-bounded |

## Environment variables

| Variable | Default | Used by |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/sidecar.sock` | sidecar |
| `EVENT_BUFFER_CAPACITY` | `10000` | sidecar |
| `DEVICES` | — | sidecar — optional comma-separated allowlist |
| `DEBUG_PORT` | — | sidecar — also serve /health on TCP if set |
| `SIDECAR_SOCKET` | `/run/spinwatch/sidecar.sock` | daemon |
| `INGEST_URL` | — | daemon |
| `INGEST_SECRET` | — | daemon + web |
| `DB_PATH` | `/data/spinwatch.db` | web |
| `PORT` | `3000` | web |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | all Go components |

## Guidelines

- Give brief status updates when working on a long task; don't go silent for more than ~30 seconds.
- NEVER commit or push automatically. Only when explicitly asked, and only once per request.
