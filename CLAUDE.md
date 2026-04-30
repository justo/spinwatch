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

Three components in one repo:

```
daemon/   → Go binary (sensor only — no DB)
web/      → Bun + Hono server (owns SQLite, serves frontend build)
frontend/ → Vite + React SPA (built into web/public at Docker build time)
schema/   → schema.sql (applied by web server on startup)
```

**Data flow:**
1. `daemon` polls `smartctl -n standby` per drive; runs `fatrace -f W` for write events
2. On state change, daemon POSTs to `web:3000/ingest/state` (and `/ingest/wake` with attributions array)
3. `web` writes to SQLite, immediately fans out to all SSE subscribers
4. Browser receives the SSE event and updates the relevant drive card — no polling

**Key design rule:** The daemon is a pure sensor. It has zero SQLite knowledge. Its only external dependency is `INGEST_URL`. The web server owns the schema, all SQL, and all browser-facing APIs.

**Current build status:** Phases 0, 1, 3, 4 are complete. Phase 2 (fatrace wake attribution) is partially done — the `fatrace` and `docker` packages are built and tested, but the wiring into `main.go` is not yet done. `main.go` calls `PostState` on every transition but never calls `PostWake`. That's the next major task.

**Testability:** All three components are fully injectable for testing. Go: `SmartctlFn` interface + `httptest.Server`. Web: `openMemoryDb()` creates an in-memory SQLite per test, routes receive `db` and `stream` as parameters. Frontend: class-based `EventSource` mock for SSE.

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
| `daemon/internal/poller/poller.go` | State machine — detects active/standby transitions |
| `daemon/internal/fatrace/runner.go` | fatrace subprocess + circular buffer |
| `daemon/internal/docker/attribution.go` | `/proc/{pid}/cgroup` parser for container attribution |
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
| `DB_PATH` | `/data/spinwatch.db` | web |
| `PORT` | `3000` | web |
| `SPINWATCH_PORT` | `7070` | compose — host-facing port |
| `LOG_LEVEL` | `info` | daemon |
