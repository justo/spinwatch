# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

### Daemon (Go)
```bash
cd daemon
go test ./...          # run all tests
go test ./internal/poller/...  # run one package
go build ./cmd/spinwatchd      # compile
go run ./cmd/spinwatchd        # run locally
```

### fatrace-sidecar (Go)
```bash
cd fatrace-sidecar
go test ./...          # run all tests
go build ./cmd         # compile
```

### smartctl-sidecar (Go)
```bash
cd smartctl-sidecar
go test ./...          # run all tests
go build ./cmd         # compile
```

### Web server (Bun + Hono)
```bash
cd web
bun test               # run all tests
bun test src/routes/ingest.test.ts  # run one file
bun run src/index.ts   # run locally (needs DB_PATH env)
```

### Frontend (Vite + React)
```bash
cd frontend
bun run vitest run     # run all tests once
bun run vitest         # run in watch mode
bun run dev            # dev server (proxies /api to localhost:3000)
bun run build          # production build → dist/
```

### Docker
```bash
docker compose up -d           # production
docker compose -f docker-compose.dev.yml up  # local dev
```

## Architecture

Four components in one repo:

```
fatrace-sidecar/  → Go binary (CAP_SYS_ADMIN + pid:host) — fanotify listener, serves events over Unix socket
smartctl-sidecar/ → Go binary (CAP_SYS_RAWIO + device access) — wraps smartctl+blkid, serves over Unix socket
daemon/           → Go binary (unprivileged) — queries sidecars via Unix socket, posts to web server
web/              → Bun + Hono server (owns SQLite, serves frontend build)
frontend/         → Vite + React SPA (built into web/public at Docker build time)
schema/           → schema.sql (applied by web server on startup)
```

**Data flow:**
1. `fatrace-sidecar` runs fanotify and buffers write events; `smartctl-sidecar` wraps smartctl+blkid
2. `daemon` polls `smartctl-sidecar /state` per drive; on wake queries `fatrace-sidecar /query` for attributions
3. On state change, daemon POSTs to `web:3000/ingest/state` (and `/ingest/wake` with attributions array)
4. `web` writes to SQLite, immediately fans out to all SSE subscribers
5. Browser receives the SSE event and updates the relevant drive card — no polling

**Key design rules:**
- The daemon is fully unprivileged. Its only external dependencies are `INGEST_URL`, `SMARTCTL_SOCKET`, and `FATRACE_SOCKET`.
- Sidecars communicate with the daemon via HTTP over tmpfs Unix sockets (no TCP, no network traffic).
- The web server owns the schema, all SQL, and all browser-facing APIs.
- Attribution is best-effort: if the fatrace-sidecar is unreachable, the wake event is still posted without attributions.

**Current build status:** Phases 0, 1, 3, 4 are complete. The sidecar split is complete — fatrace-sidecar and smartctl-sidecar are fully implemented and tested. The daemon now uses sidecar clients for all hardware access.

**Testability:** All four components are fully injectable for testing. Go: `SmartctlFn`/`StateFn`/`InventoryFn` interfaces + `httptest.Server`. Sidecars: `Handler()` method returns mux for in-process test without real Unix sockets. Web: `openMemoryDb()` creates an in-memory SQLite per test, routes receive `db` and `stream` as parameters. Frontend: class-based `EventSource` mock for SSE.

## Schema highlights

The schema (`schema/schema.sql`) was redesigned — physical disk identity is separated from pool membership. Key tables:

- `disks` — one row per physical drive; keyed by serial number. No `device` or `pool` columns.
- `pool_memberships` — time-bounded records of which pool + device path each disk has. `left_at IS NULL` = currently active. All lookups by device path go through this table.
- `disk_states` / `wake_events` / `load_cycles` — keyed by `disk_id`, survive pool changes.
- `wake_attributions` — N rows per wake event (one per waking process). `container_name` is null for bare system processes (`smbd`, `rsync`, `kworker`).
- `daemon_status` — single-row heartbeat table (`CHECK(id=1)`). `/ingest/ping` writes here; `/api/daemon` reads here.

`registerDisk()` in `web/src/db/index.ts` is the key DB function — handles serial lookup, device-path fallback, and pool membership lifecycle in one transaction.

## Key files

| File | Purpose |
|---|---|
| `fatrace-sidecar/internal/fatrace/buffer.go` | Circular ring buffer + fanotify event parser |
| `fatrace-sidecar/internal/fatrace/fanotify_linux.go` | Linux fanotify listener (CAP_SYS_ADMIN required) |
| `fatrace-sidecar/internal/docker/attribution.go` | `/proc/{pid}/cgroup` parser for container attribution |
| `fatrace-sidecar/internal/server/server.go` | HTTP-over-Unix-socket server for fatrace queries |
| `smartctl-sidecar/internal/smartctl/smartctl.go` | smartctl wrapper — state + inventory queries |
| `smartctl-sidecar/internal/pool/pool.go` | blkid parser — ZFS pool discovery |
| `smartctl-sidecar/internal/server/server.go` | HTTP-over-Unix-socket server for smartctl queries |
| `daemon/internal/sidecar/sidecar.go` | HTTP clients for both sidecars (Unix socket transport) |
| `daemon/internal/poller/poller.go` | State machine — detects active/standby transitions |
| `daemon/internal/ingest/client.go` | HTTP client for all `/ingest/*` endpoints |
| `web/src/db/index.ts` | SQLite helpers — `openMemoryDb()` for tests, `openDb()` for prod |
| `web/src/routes/ingest.ts` | Daemon-facing endpoints — writes DB + emits SSE |
| `web/src/routes/api.ts` | Browser-facing REST + SSE stream |
| `web/src/stream.ts` | `EventStream` class — pub/sub fan-out to SSE clients |
| `frontend/src/hooks/useEventStream.ts` | React hook for the SSE connection |
| `schema/schema.sql` | Single source of truth for the DB schema |

## Environment variables

| Variable | Default | Used by |
|---|---|---|
| `INGEST_URL` | — | daemon — base URL for web server |
| `INGEST_SECRET` | — | daemon + web — shared bearer token |
| `SMARTCTL_SOCKET` | `/run/spinwatch/smartctl.sock` | daemon — path to smartctl-sidecar Unix socket |
| `FATRACE_SOCKET` | `/run/spinwatch/fatrace.sock` | daemon — path to fatrace-sidecar Unix socket |
| `SOCKET_PATH` | `/run/spinwatch/smartctl.sock` or `fatrace.sock` | sidecars — socket to listen on |
| `WATCH_PATHS` | — | fatrace-sidecar — colon-separated paths to watch (required) |
| `DEVICES` | — | smartctl-sidecar — optional comma-separated device allowlist |
| `DEBUG_PORT` | — | fatrace-sidecar — if set, also serve /health on TCP |
| `DB_PATH` | `/data/spinwatch.db` | web |
| `PORT` | `3000` | web |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | all Go components |

## Guidelines
* Provide the users with regular, brief, status updates when working on a long task or thinking for longer than 30 seconds. Do not leave the user without any updates for that long.
* NEVER commit automatically. NEVER push automatically. Only do so if I request you to, and only that one time (ask permission for every commit or push).
