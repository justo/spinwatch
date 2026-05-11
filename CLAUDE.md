# CLAUDE.md

## Commands

### Probe (Go)
```bash
cd probe
go test ./...
go build ./cmd
```

### Web (Bun + Hono — includes the in-process poll loop)
```bash
cd web
bun test
bun run src/index.ts   # needs DB_PATH; set PROBE_SOCKET to enable the poll loop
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
web    (unprivileged)   poll loop + SQLite + REST/SSE + frontend static files
```

- `probe` exposes `GET /drives`, `GET /events/query`, `GET /health` over `/run/spinwatch/probe.sock`
- `web` runs an in-process poll loop that calls the probe, detects state transitions, writes wake events + attributions to SQLite directly, and emits SSE
- `web` also owns the browser API + frontend static file serving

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
| `web/src/poller/probe-client.ts` | HTTP client for the probe (Unix socket or TCP) |
| `web/src/poller/state-machine.ts` | normalizePowerMode, isSleep, per-device last-state tracker |
| `web/src/poller/attribution.ts` | Group probe events → WakeAttribution[] with confidence rating |
| `web/src/poller/loop.ts` | Poll loop — fetch /drives, registerDisk, detect transitions, insertWake, SSE |
| `web/src/db/index.ts` | SQLite helpers — openMemoryDb() for tests, openDb() for prod |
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
| `PROBE_SOCKET` | `/run/spinwatch/probe.sock` | web — Unix socket path to the probe; if unset, the poll loop is disabled |
| `PROBE_TCP_URL` | — | web — alternative to `PROBE_SOCKET` (e.g. `http://probe:7072`) |
| `PROBE_API_KEY` | — | web — `X-API-Key` value sent with `PROBE_TCP_URL` requests |
| `POLL_INTERVAL_SECONDS` | — | web — overrides DB `poll_interval_seconds` if set |
| `DB_PATH` | `/data/spinwatch.db` | web |
| `PORT` | `3000` | web |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | probe |

## Guidelines

- Give brief status updates when working on a long task; don't go silent for more than ~30 seconds.
- NEVER commit or push automatically. Only when explicitly asked, and only once per request.
