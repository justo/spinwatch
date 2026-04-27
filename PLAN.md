# SpinWatch — Project Plan

**Goal:** Build a self-hosted Docker app that monitors HDD park/wake state on a Linux NAS, attributes wakes to the responsible process or container, and presents a real-time dashboard.

**Stack:** Go (daemon) + Bun + Hono (web server + API) + SQLite (web server only) + Vite + React (frontend)

---

## Phase 0 — Project scaffold ✅ COMPLETE

- [x] Monorepo structure: `daemon/`, `web/`, `frontend/`, `schema/`
- [x] README + design docs
- [x] `schema/schema.sql` extracted
- [x] Docker Compose (`docker-compose.yml` + `docker-compose.dev.yml`)
- [x] `daemon/Dockerfile`, `web/Dockerfile`
- [x] `.env.example`
- [x] Go module init (`daemon/go.mod`)
- [x] Bun + Hono project init (`web/`)
- [x] Vite + React project init (`frontend/`)
- [x] Test infrastructure wired up in all three (go test, bun test, vitest)
- [x] Skeleton source files + passing tests for all internal packages
- [ ] CI (basic Go build + bun typecheck + vitest run)

---

## Phase 1 — Daemon MVP (Go) ✅ COMPLETE

**Goal:** A daemon that reliably detects disk state changes and POSTs them to the web server. No wake attribution yet — just the state machine.

### Tasks

- [x] **Device auto-discovery** — `internal/discover`: reads `/sys/block/*/queue/rotational`, returns sorted list of spinning HDDs. No drive I/O.
- [x] **Config polling** — `pollConfigWithRetry` in `main.go`: calls `GET /ingest/config` with exponential backoff until web server is up. `POLL_INTERVAL_SECONDS` env overrides server value.
- [x] **Disk inventory** — `internal/inventory`: `smartctl -j -d sat -n never -i` at startup. POSTs to `/ingest/disks`. Uses `-n never` (acceptable once at startup). `Parse()` exported for unit tests.
- [x] **Disk poller** — `internal/poller`: goroutine per device, polls `smartctl -j -n standby -d sat -i` at configured interval. `-d sat` required inside Docker (SATA drives auto-detect as SCSI without it). `normalizePowerMode` in `Poller.Run` (not in SmartctlFn) so all implementations benefit.
- [x] **Graceful shutdown** — context cancellation propagates to all goroutines via `signal.NotifyContext`.
- [x] **Tests** — 21 tests passing across all packages. `TestMultiplePollersShareChannel`, `TestNormalizePowerMode`, inventory fixture tests, discover synthetic `/sys/block` tests.
- [x] **CSV capture mode** — `CSV_DIR` env triggers standalone mode: one CSV per drive, every poll logged, no web server needed. Used to validate real drive behaviour on TrueNAS.
- [x] **Capture Docker image** — `tools/capture/Dockerfile`: 3-stage build (smctl 7.5 + Go binary), confirmed working on TrueNAS 25.10.

### Key discoveries during Phase 1

- Docker containers must use `-d sat` + `SYS_RAWIO` capability for ATA CHECK POWER MODE to work. Without it, drives appear as plain SCSI and `power_mode` is absent.
- smctl 7.5 ships in the daemon container (Alpine edge package). Full EPC sub-states confirmed live on TrueNAS: HGST returns `ACTIVE or IDLE` (0xFF), Seagate Exos returns `IDLE_A`/`IDLE_B` (0x81/0x82).
- HGST artemis drives (`sda`, `sdb`, `sdf`) enter STANDBY cleanly via `hdparm -y` and hold it. Seagate Exos tank drives (`sdd`, `sde`) also reach STANDBY — confirmed via live capture.
- Simultaneous 3-drive wake on artemis pool observed in capture data. Wake attribution (Phase 2) is needed to identify the responsible process.

### Deliverable
Daemon runs in Docker, writes `disk_states` rows reliably. Verify with `sqlite3 /data/spinwatch.db 'select * from disk_states order by recorded_at desc limit 20'`.

---

## Phase 2 — Wake attribution (Go)

**Goal:** When a disk transitions from standby → active, record what caused it.

### Approach
Run `fatrace -f W` as a subprocess. Continuously buffer its output (circular buffer, last 60 seconds of events). On a standby→active transition, inspect the buffer for writes to paths on that disk's pool mountpoint in the ±5s window around the wake timestamp. The most recent matching process is the likely waker.

### Tasks

- [ ] **fatrace runner** — goroutine that spawns `fatrace -f W`, reads stdout line by line, parses `process(pid):WRITE path`, pushes into circular buffer.
- [ ] **Buffer query** — given a wake timestamp and a set of pool mount paths, return the best matching fatrace entry in the ±5s window.
- [ ] **Docker attribution** — given a waker PID, read `/proc/{pid}/cgroup` to extract the Docker container ID. Look up container name via `/var/run/docker.sock` (needs socket mount). Cache container ID → name map, invalidate on container start/stop events.
- [ ] **Attribution confidence** — tag each wake event: `high` (direct write to pool path ≤2s before wake), `medium` (indirect match or wider window), `low` (no fatrace match — woke for unknown reason, possibly thermal/SMART).
- [ ] **Write wake_events** — persist full attribution record to SQLite.
- [ ] **Fallback** — if fatrace isn't available (container privilege issue), log a warning and skip attribution (still records the state change).
- [ ] **Integration test** — script that writes to a test path, verifies a wake event is recorded with correct attribution.

### Deliverable
`wake_events` table populates when drives wake. Attribution is correct for the common cases (Plex, Transmission, Syncthing writes).

---

## Phase 3 — Web server + REST API (Bun + Hono)

**Goal:** HTTP API over the SQLite data. No frontend yet — just verified endpoints.

### Stack choices
- **Bun** runtime (built-in SQLite via `Bun.sqlite`, fast startup, TypeScript native)
- **Hono** framework (lightweight, clean middleware, excellent TS types)
- **Drizzle ORM** for typed queries (optional — raw SQL is fine for this data size)

### Tasks

- [ ] **`bun init`** — TypeScript project, Hono, Drizzle (or raw `Bun.sqlite`)
- [ ] **DB reader** — open SQLite at `$DB_PATH` (from env), read-only connection for most queries, read-write for config endpoint.
- [ ] **`GET /api/disks`** — current state of all watched disks (device, label, pool, current state, last_state_change, wake_count_today)
- [ ] **`GET /api/disks/:id/states`** — paginated state history for one disk. Query params: `from`, `to` (unix timestamps), `limit`.
- [ ] **`GET /api/events`** — recent wake events across all disks. Query params: `disk_id`, `from`, `to`, `limit`.
- [ ] **`GET /api/events/:id`** — single wake event with full attribution detail.
- [ ] **`GET /api/stats`** — aggregate stats: wakes per drive today/7d/30d, total standby time, estimated spinup count vs rated max.
- [ ] **`GET /api/config`** — current config key-value pairs.
- [ ] **`PATCH /api/config`** — update config. Web server writes to SQLite; daemon picks up on next poll cycle.
- [ ] **SSE endpoint `GET /api/stream`** — server-sent events. Daemon can't push directly, so the web server polls `disk_states` every 5s for rows newer than the last seen ID and emits them. Alternatively: daemon writes a `notifications` table and web server tails it.
- [ ] **Validation + error handling** — Hono's built-in validator or Zod for request bodies.
- [ ] **API tests** — Bun's built-in test runner, mock SQLite for unit tests.

### Deliverable
All endpoints return correct data. Verified with `curl` or Bruno/Insomnia. SSE stream emits events when daemon writes new state changes.

---

## Phase 4 — Frontend dashboard

**Goal:** A real-time dashboard showing drive states, wake history, and attribution detail.

### Stack choices
**Option A — Vanilla TS + HTMX:** Hono can render server-side HTML (JSX), HTMX handles SSE and partial updates. Minimal JS, no build step. Good for a utility app.

**Option B — React + Vite (served separately in dev, built into `web/public` for prod):** More flexible for interactive components (charts, config forms). Adds complexity but you know the ecosystem.

**Recommendation:** Start with Option A (Hono JSX + HTMX) for the read-only dashboard, switch to React only if the config UI gets complex. Defer this decision until Phase 3 is done.

### Pages / components

- [ ] **`/` Dashboard** — grid of drive cards. Each card: device name, pool, current state (spinning 🔄 / parked 💤), time in current state, wake count today. Cards update live via SSE.
- [ ] **`/drives/:id` Drive detail** — timeline chart of park/wake events (last 7 days), list of wake events with waker attribution, load cycle count trend.
- [ ] **`/events` Event log** — filterable table of all wake events. Click row to expand attribution detail.
- [ ] **`/config` Config** — form to set: watched devices, poll interval, fatrace enable/disable, data retention, notification settings (future).
- [ ] **Theme** — clean, dark-mode by default (it's a server dashboard). No external CSS framework required.

### Deliverable
Dashboard loads, shows live drive states, event log works, config form persists changes that daemon picks up.

---

## Phase 5 — Docker packaging

**Goal:** Two clean Docker images, a working Compose file, and a TrueNAS-compatible deployment.

### Tasks

- [ ] **`daemon/Dockerfile`** — multi-stage: `golang:1.23-alpine` builder → `alpine:3.20` runtime. Install `smartctl` (from `smartmontools`), `fatrace`, `hdparm`. Final image ~30–40 MB.
- [ ] **`web/Dockerfile`** — multi-stage: `oven/bun:1-alpine` builder → `oven/bun:1-alpine` runtime. Copy built assets. Final image ~60–80 MB.
- [ ] **`docker-compose.yml`** — production config. Named volume `spinwatch-db` shared between both containers. Daemon: `privileged: true`, `/dev:/dev` passthrough, `/var/run/docker.sock` mount. Web: port `7070:3000`.
- [ ] **`docker-compose.dev.yml`** — override for local dev: source mounts, hot reload, exposed SQLite port for inspection.
- [ ] **`.env.example`** — `DB_PATH`, `SPINWATCH_PORT`, `LOG_LEVEL`, `POLL_INTERVAL_SECONDS`, `RETENTION_DAYS`.
- [ ] **TrueNAS Custom App** — document the exact fields for deploying via the TrueNAS app UI (equivalent to Compose, but in form fields).
- [ ] **Health checks** — `HEALTHCHECK` in both Dockerfiles. Daemon: checks that DB is writable and last poll was recent. Web: `GET /healthz`.

### Deliverable
`docker compose up -d` works on a fresh machine. App is accessible and functional.

---

## Phase 6 — Polish and extras

These are post-MVP. Decide which ones are worth building after the core is stable.

- [ ] **Notifications** — webhook (ntfy.sh, Pushover) when a drive wakes unexpectedly during a quiet window
- [ ] **Expected wake schedule** — mark certain time windows as "expected active" (e.g. 6–11pm Plex time). Alert only on wakes outside those windows.
- [ ] **SMART health overlay** — show load cycle count trend on the drive detail page alongside wake events
- [ ] **Export** — CSV or JSON export of wake events for a date range
- [ ] **TrueNAS catalog submission** — package as a proper TrueNAS app catalog entry

---

## Database schema

Located at `schema/schema.sql`. Applied by the daemon on startup.

```sql
-- Watched drives
CREATE TABLE IF NOT EXISTS disks (
  id          INTEGER PRIMARY KEY,
  device      TEXT NOT NULL UNIQUE,   -- /dev/sdb
  label       TEXT,                   -- artemis-1
  pool        TEXT,                   -- artemis
  model       TEXT,
  serial      TEXT,
  watched     INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);

-- Power state time-series
CREATE TABLE IF NOT EXISTS disk_states (
  id          INTEGER PRIMARY KEY,
  disk_id     INTEGER NOT NULL REFERENCES disks(id),
  state       TEXT NOT NULL CHECK(state IN ('active','standby')),
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_disk_states_disk_time ON disk_states(disk_id, recorded_at DESC);

-- Wake attribution events
CREATE TABLE IF NOT EXISTS wake_events (
  id                    INTEGER PRIMARY KEY,
  disk_id               INTEGER NOT NULL REFERENCES disks(id),
  woken_at              INTEGER NOT NULL,
  waker_pid             INTEGER,
  waker_process         TEXT,
  waker_path            TEXT,
  container_id          TEXT,
  container_name        TEXT,
  attribution_confidence TEXT CHECK(attribution_confidence IN ('high','medium','low','unknown'))
);
CREATE INDEX IF NOT EXISTS idx_wake_events_disk_time ON wake_events(disk_id, woken_at DESC);

-- Load cycle snapshots (from SMART, read at each wake)
CREATE TABLE IF NOT EXISTS load_cycles (
  id          INTEGER PRIMARY KEY,
  disk_id     INTEGER NOT NULL REFERENCES disks(id),
  count       INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL
);

-- Configuration key-value store
CREATE TABLE IF NOT EXISTS config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Default config
INSERT OR IGNORE INTO config VALUES
  ('poll_interval_seconds', '30', unixepoch()),
  ('fatrace_enabled', 'true', unixepoch()),
  ('retention_days', '90', unixepoch()),
  ('attribution_window_seconds', '5', unixepoch());
```

---

## Key design decisions

**Why no shared SQLite between daemon and web server?**
The original design had both containers sharing a SQLite volume. Revised: daemon is a pure HTTP sensor, web server owns the DB entirely. This eliminates concurrent-write races, keeps the daemon dependency-free, and means the daemon can run anywhere that has network access to the web server.

**Why Go for the daemon?**
Long-running process, goroutine-per-drive concurrency, shells out to `smartctl` and `fatrace`, static binary. Correct fit.

**Why Bun + Hono?**
Built-in SQLite (`Bun.sqlite`) means no CGo or native addon compilation in Docker. Hono has excellent TypeScript types. Both start fast.

**Why Vite + React for the frontend?**
Dashboard has live-updating cards, timeline charts, and a config form — enough interactive state to justify a component model. Built output is bundled into the web container at Docker build time; no separate frontend container in production.

**Why SSE instead of WebSockets?**
Browser only needs to receive updates, never send them. SSE is one-way, simpler, has native browser reconnection, and works through most proxies. `EventSource` is a standard browser API.

---

## Testing plan

### Daemon — `go test ./...`

| Package | What's tested | Key technique |
|---|---|---|
| `internal/poller` | State machine transitions, no spurious events | Inject `SmartctlFn` to avoid shelling out |
| `internal/fatrace` | Line parser, circular buffer query + wrap | Pure data functions, no subprocess |
| `internal/docker` | cgroup v1/v2 parser, non-container lines | `ParseCgroupLine()` exported for direct testing |
| `internal/ingest` | Each POST/GET method sends correct JSON to correct path | `httptest.NewServer` captures outbound requests |

### Web server — `bun test`

Each test file calls `openMemoryDb()` for a fresh in-memory SQLite with the schema applied. Routes receive `db` and `stream` as parameters — no module-level globals to stub.

| File | What's tested |
|---|---|
| `routes/ingest.test.ts` | All ingest endpoints write correct rows; SSE events emitted; auth middleware |
| `routes/api.test.ts` | All browser endpoints return correct shapes; config patch roundtrip; device toggle |

### Frontend — `vitest`

| File | What's tested | Key technique |
|---|---|---|
| `components/DriveCard.test.tsx` | State badge, time formatting, wake count, label fallback | React Testing Library |
| `components/EventLog.test.tsx` | Row render, empty state, filter narrowing | userEvent for typing |
| `hooks/useEventStream.test.ts` | State/wake handlers called; unmount closes connection | Class-based `EventSource` mock |
