# CLAUDE.md

## Commands

### Probe (Go)
```bash
cd probe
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
probe  (privileged)     CAP_SYS_ADMIN + CAP_SYS_RAWIO + pid:host + /dev + /mnt
app    (unprivileged)   daemon poll loop + SQLite + REST/SSE + frontend
```

- `probe` exposes `GET /drives`, `GET /events/query`, `GET /health` over `/run/spinwatch/probe.sock`
- `daemon` polls probe, detects state transitions, POSTs to `web`
- `web` owns SQLite, serves browser API + SSE + frontend static files

See `docs/REQUIREMENTS.md` for the full API spec.

## Key files

| File | Purpose |
|---|---|
| `probe/internal/drives/smartctl.go` | smartctl wrapper — State(), Inventory() |
| `probe/internal/drives/pool.go` | blkid + zfs list — DiscoverPools(), DiscoverWatchPaths() |
| `probe/internal/events/buffer.go` | Sliding event window (fixed-capacity circular buffer) |
| `probe/internal/events/capture/fanotify_linux.go` | fanotify listener (CAP_SYS_ADMIN) |
| `probe/internal/events/attribution/attribution.go` | ContainerID() via /proc/{pid}/cgroup |
| `probe/internal/server/server.go` | HTTP API over Unix socket |
| `daemon/internal/probe/probe.go` | Probe HTTP client (needs refactor — still uses old two-socket model) |
| `daemon/internal/poller/poller.go` | State machine — standby/active transitions |
| `daemon/internal/ingest/client.go` | HTTP client for /ingest/* endpoints |
| `web/src/db/index.ts` | SQLite helpers — openMemoryDb() for tests, openDb() for prod |
| `web/src/routes/ingest.ts` | Daemon-facing ingest endpoints |
| `web/src/routes/api.ts` | Browser-facing REST + SSE |
| `schema/schema.sql` | DB schema — disks keyed by serial, pool_memberships time-bounded |

## Environment variables

| Variable | Default | Used by |
|---|---|---|
| `SOCKET_PATH` | `/run/spinwatch/probe.sock` | probe |
| `EVENT_BUFFER_CAPACITY` | `10000` | probe |
| `DEVICES` | — | probe — optional comma-separated allowlist |
| `DEBUG_PORT` | — | probe — also serve full API on TCP if set |
| `API_KEY` | — | probe — require this key on the TCP port (Bearer / X-API-Key); /health exempt |
| `SMARTCTL_SOCKET` | `/run/spinwatch/smartctl.sock` | daemon |
| `FATRACE_SOCKET` | `/run/spinwatch/fatrace.sock` | daemon |
| `INGEST_URL` | — | daemon |
| `INGEST_SECRET` | — | daemon + web |
| `DB_PATH` | `/data/spinwatch.db` | web |
| `PORT` | `3000` | web |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | all Go components |

## Guidelines

- Give brief status updates when working on a long task; don't go silent for more than ~30 seconds.
- NEVER commit or push automatically. Only when explicitly asked, and only once per request.
