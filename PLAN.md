# SpinWatch — Project Plan

**Goal:** Build a self-hosted Docker app that monitors HDD park/wake state on a Linux NAS, attributes wakes to the responsible process or container, and presents a real-time dashboard.

**Stack:** Go (daemon) + Bun + Hono (web server + API) + SQLite (web server only) + Vite + React (frontend)

---

## Phase 0 — Project scaffold ✅ COMPLETE

- [x] Monorepo structure: `daemon/`, `web/`, `frontend/`, `schema/`
- [x] README + design docs
- [x] `schema/schema.sql` — see current schema below; was redesigned in a later session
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
- [x] **Config polling** — `pollConfigWithRetry` in `main.go`: calls `GET /ingest/config` with exponential backoff until web server is up. `POLL_INTERVAL_SECONDS` env overrides server value. Also picks up `PingIntervalSeconds` for the heartbeat loop.
- [x] **Disk inventory** — `internal/inventory`: `smartctl -j -d sat -n never -i` at startup. POSTs to `/ingest/disks`. Uses `-n never` (acceptable once at startup). `Parse()` exported for unit tests.
- [x] **Pool discovery** — `internal/pool`: runs `blkid -o export` at startup, parses `TYPE=zfs_member` + `LABEL=<pool>` to build device→pool map. Handles SATA (`sda1`→`sda`) and NVMe (`nvme0n1p1`→`nvme0n1`) partition stripping. Pool included in `DiskRecord` sent to `/ingest/disks`. `util-linux` added to daemon Dockerfile runtime for full `blkid` (busybox blkid lacks ZFS detection).
- [x] **Disk poller** — `internal/poller`: goroutine per device, polls `smartctl -j -n standby -d sat -i` at configured interval. `-d sat` required inside Docker (SATA drives auto-detect as SCSI without it). `normalizePowerMode` in `Poller.Run` (not in SmartctlFn) so all implementations benefit.
- [x] **Heartbeat** — `pingLoop` in `main.go`: POSTs to `/ingest/ping` at `ping_interval_seconds` (default 5s, separate from poll interval). Web server writes to `daemon_status` table; browser shows liveness indicator.
- [x] **Graceful shutdown** — context cancellation propagates to all goroutines via `signal.NotifyContext`.
- [x] **Tests** — all packages pass (`go test ./...`). Covers state machine transitions, normalize, inventory parsing, discover with synthetic `/sys/block`, ingest client HTTP contract.
- [x] **CSV capture mode** — `CSV_DIR` env triggers standalone mode: one CSV per drive, every poll logged, no web server needed. Used to validate real drive behaviour on TrueNAS.
- [x] **Capture Docker image** — `tools/capture/Dockerfile`: 3-stage build (smctl 7.5 + Go binary), confirmed working on TrueNAS 25.10.

### Key discoveries during Phase 1

- Docker containers must use `-d sat` + `SYS_RAWIO` capability for ATA CHECK POWER MODE to work.
- smctl 7.5 ships in the daemon container. Full EPC sub-states confirmed live on TrueNAS.
- HGST artemis drives enter STANDBY cleanly. Seagate Exos tank drives also reach STANDBY.
- Simultaneous 3-drive wake on artemis pool observed. Wake attribution (Phase 2) is needed.

---

## Phase 2 — Wake attribution (Go) ⏳ PARTIALLY COMPLETE

**Goal:** When a disk transitions from sleep → spinning, record what caused it.

### Approach
Run `fatrace -f W` as a subprocess. Continuously buffer its output (circular buffer, last N seconds). On a sleep→spinning transition, inspect the buffer for writes to paths on that disk's pool mountpoint in the ±`attribution_window_seconds` window. Multiple matching processes each get an attribution row. Container identity is resolved by reading `/proc/{pid}/cgroup`.

### Tasks

- [x] **fatrace runner** — `internal/fatrace/runner.go`: goroutine that spawns `fatrace -f W`, reads stdout line by line, parses `process(pid):WRITE path`, pushes into circular buffer. `Parse()` and `Buffer` are exported and unit-tested.
- [x] **Buffer query** — `Buffer.Query(at, window, pathPrefixes)`: returns all events within `[at-window, at+window]` whose path starts with any of the given prefixes. Tested including circular wrap.
- [x] **Docker attribution (cgroup parsing)** — `internal/docker/attribution.go`: `ContainerID(pid)` reads `/proc/{pid}/cgroup` and extracts Docker container ID via regex for both cgroup v1 and v2 layouts. `ParseCgroupLine()` exported for tests.
- [ ] **Container name resolution** — given a container ID, look up the human-readable name via `/var/run/docker.sock`. The daemon needs the socket mounted (`/var/run/docker.sock:/var/run/docker.sock`). Cache container ID → name map.
- [ ] **Wire into transition handler** — `drainTransitions` in `main.go` currently only calls `PostState`. It should also: start the fatrace runner goroutine on startup, and on each sleep→spinning transition, query the buffer, resolve container names, and call `PostWake` with the attributions array.
- [ ] **Fallback** — if fatrace isn't available (privilege issue), log warning and skip attribution; still record the wake event.
- [ ] **Integration test** — write to a test path, verify a wake event with the correct attribution is POSTed.

### WakePayload shape (already defined in `internal/ingest/client.go`)

```go
type WakeAttribution struct {
    ProcessName   string `json:"process_name"`   // from fatrace, e.g. "php-fpm", "smbd"
    PID           int    `json:"pid,omitempty"`
    ContainerID   string `json:"container_id,omitempty"`
    ContainerName string `json:"container_name,omitempty"` // resolved from Docker socket
    Pool          string `json:"pool,omitempty"`
    WriteCount    int    `json:"write_count"`
    FirstWriteAt  int64  `json:"first_write_at"`
    LastWriteAt   int64  `json:"last_write_at"`
    Confidence    string `json:"confidence"`      // "high" | "medium" | "low" | "unknown"
}

type WakePayload struct {
    Device       string            `json:"device"`
    WokenAt      int64             `json:"woken_at"`
    Attributions []WakeAttribution `json:"attributions,omitempty"`
}
```

### Deliverable
`wake_events` and `wake_attributions` tables populate when drives wake. Attribution is correct for: Nextcloud uploads (php-fpm in nextcloud container), Syncthing sync, smbd file access, rsync replication, and unattributed wakes (empty attributions slice).

---

## Phase 3 — Web server + REST API (Bun + Hono) ✅ COMPLETE

**Goal:** HTTP API over the SQLite data, plus real-time SSE push.

### What was built

- **`web/src/db/index.ts`** — all SQLite helpers: `openDb()`, `openMemoryDb()` (for tests), `registerDisk()` (serial-based upsert with pool membership management), `getDiskIdByDevice()`, `insertState()`, `insertWake()` (writes both `wake_events` and `wake_attributions` in one transaction), `insertLoadCycle()`, `getWatchedDevices()`, `getConfig()`.
- **`web/src/routes/ingest.ts`** — all daemon-facing endpoints: `POST /ingest/disks`, `POST /ingest/state` (resolves tier server-side), `POST /ingest/wake` (attributions array), `POST /ingest/load-cycle`, `POST /ingest/ping` (writes to `daemon_status`, not config), `GET /ingest/config` (includes `ping_interval_seconds`). Bearer token auth middleware.
- **`web/src/routes/api.ts`** — all browser-facing endpoints: `GET /api/disks` (joins pool_memberships), `GET /api/disks/:id`, `GET /api/disks/:id/states`, `GET /api/events` (primary attribution inlined via correlated subquery), `GET /api/events/:id`, `GET /api/stats` (top_waker_7d from wake_attributions), `GET /api/daemon` (reads daemon_status, compares against ping_interval_seconds × 3), `GET /api/config`, `PATCH /api/config`, `GET /api/config/devices`, `PATCH /api/config/devices/:id` (label only), `GET /api/stream` (SSE).
- **`web/src/stream.ts`** — `EventStream` class: pub/sub fan-out to SSE clients. Daemon ingest POST → immediate emit → all open browser connections update.
- **`web/src/specs.ts`** — drive spec matching: `matchSpec(model)` returns spec (e.g. `seagate-exos`). `resolveTier(rawState, spec)` maps EPC state strings to `spinning` | `low_power` | `sleep`. Key pattern: `/^ST\d+N[MTE]/i` for Seagate Exos (NM, NT, NE models). 14 tests in `specs.test.ts`.
- **42 tests passing** across `ingest.test.ts` and `api.test.ts`.

### SSE fan-out (no polling)
The daemon POSTs to `/ingest/state` → web server writes to SQLite and immediately calls `stream.emit('state', data)` → all SSE subscribers receive the event in < 1ms. No polling anywhere in the chain.

---

## Phase 4 — Frontend dashboard ✅ COMPLETE

**Goal:** A real-time dashboard showing drive states and wake history.

### What was built

- **`frontend/src/App.tsx`** — main layout: header with daemon liveness indicator, stats bar, two-column pool grid. Disks grouped by pool via `Map<string, Disk[]>`. Global `<Tooltip id="sw-timeline-tip" float />` for timeline hover. Fetches `/api/disks` on mount, polls `/api/daemon` every 30s. SSE state events update individual drive cards in place.
- **`frontend/src/components/DriveCard.tsx`** — individual drive card: tier badge (spinning/low-power/sleep), drive name and device path, fetches 25h of state history on mount, renders `StateTimeline`, shows wake count today/7d and load cycle count. Accepts `pendingState` prop for SSE-driven optimistic updates.
- **`frontend/src/components/StateTimeline.tsx`** — SVG gantt timeline (no charting library). `windowMinutes` prop; adaptive tick intervals (5m/30m/1h/6h). Hover tooltips via `data-tooltip-id="sw-timeline-tip"` + `react-tooltip@6`. Three instances per card: 15m / 2h / 24h windows.
- **`frontend/src/components/DebugPanel.tsx`** — raw DB dump panel: fetches all API endpoints and renders as JSON with a Refresh button.
- **`frontend/src/components/EventLog.tsx`** — filterable wake event list. Filters by container name or process name. Shows `container_name ?? waker_process` for display; handles null container_name for non-containerised wakers (smbd, rsync, etc.).
- **`frontend/src/hooks/useEventStream.ts`** — React hook that opens `EventSource('/api/stream')` on mount, dispatches typed events to caller-provided handlers, closes on unmount.
- **`frontend/src/api/index.ts`** — typed API client. All response types defined here. `WakeEvent.container_name` is `string | null` to handle both Docker and system process wakers.
- **`frontend/src/index.css`** — dark theme with CSS variables. Tier colours: spinning=green, low_power=amber, sleep=slate.
- **17 tests passing** across DriveCard, EventLog, useEventStream.

---

## Phase 5 — Docker packaging ✅ COMPLETE

- [x] **`daemon/Dockerfile`** — 4-stage build: smctl 7.5 (Alpine edge), fatrace from source, Go builder, Alpine 3.21 runtime. `util-linux` included for `blkid` ZFS pool detection. `SYS_RAWIO`, `SYS_ADMIN`, `DAC_READ_SEARCH` caps in Compose.
- [x] **`web/Dockerfile`** — 2-stage: builds frontend, bundles into web container. Copies `schema/`. Health check on `GET /health`.
- [x] **`/health` endpoint** — implemented in `web/src/index.ts`.
- [x] **TrueNAS deployment** — `deploy.sh` builds + ships tarball to freenas; `remote-load.sh` loads images on TrueNAS (sudo required). TrueNAS App UI with Custom App YAML pointing to on-disk compose file via `include:`. `pull_policy: never` to use locally loaded images.
- [x] **AppArmor fix** — removed `/proc:/proc:ro` volume mount from daemon (it made `/proc/thread-self/attr/apparmor/exec` read-only, blocking runc's AppArmor label write).
- [x] **Verify end-to-end** — running live on TrueNAS SCALE 25.x with 5 drives reporting state.

---

## Phase 6 — Polish and extras

Post-MVP. Decide which ones are worth building after the core is stable.

- [ ] **Notifications** — webhook (ntfy.sh, Pushover) when a drive wakes unexpectedly
- [ ] **Expected wake schedule** — mark certain time windows as "expected active" (e.g. during a nightly backup window). Alert only on wakes outside those windows.
- [ ] **SMART health overlay** — show load cycle count trend on the drive detail page alongside wake events
- [ ] **Export** — CSV or JSON export of wake events for a date range
- [ ] **TrueNAS catalog submission** — package as a proper TrueNAS app catalog entry

---

## Database schema

Current schema is in `schema/schema.sql`. Applied by the web server on startup (not the daemon). The schema was significantly redesigned — do not rely on older summaries in chat logs.

### Key design decisions

**Physical disk identity is separate from pool membership.** The `disks` table is keyed by serial number (stable hardware identity). `pool_memberships` tracks which pool each disk is in and which `/dev/sdX` path it has, over time, as a bounded history. A disk with `left_at IS NULL` in `pool_memberships` is currently active.

**`registerDisk()` handles the full lifecycle** in one transaction: serial-based lookup → device-path fallback → INSERT if new → manage membership (no-op, UPDATE device, or close+reopen for pool change).

**Wake attribution is a separate table.** `wake_events` has one row per wake (disk_id, woken_at). `wake_attributions` has N rows per wake — one per distinct process observed writing in the window. The API returns the primary attribution (highest confidence, most writes) inlined on the event.

**Daemon liveness is not in `config`.** `daemon_status` is a single-row table (`CHECK(id = 1)`) with only `last_ping`. The `/api/daemon` endpoint compares `last_ping` against `ping_interval_seconds × 3` (not `poll_interval_seconds`). Default ping interval is 5s; poll interval is 30s.

**All time-series tables (disk_states, wake_events, load_cycles) are keyed by `disk_id`**, not device path. They survive pool changes and device-path reassignments across reboots.

### Table summary

| Table | Purpose |
|---|---|
| `disks` | Physical hardware — serial, model, spec_id, label |
| `pool_memberships` | Time-bounded membership: disk ↔ pool ↔ device path |
| `disk_states` | Power state time-series (raw_state + tier) per disk_id |
| `wake_events` | One row per drive wake |
| `wake_attributions` | One row per process per wake (multiple per event) |
| `load_cycles` | SMART load cycle count snapshots |
| `daemon_status` | Single-row heartbeat table (id CHECK = 1) |
| `config` | User-editable key-value: poll_interval_seconds, ping_interval_seconds, fatrace_enabled, retention_days, attribution_window_seconds |

---

## Testing plan

### Daemon — `go test ./...` (run from `daemon/` directory)

| Package | What's tested |
|---|---|
| `internal/poller` | State machine transitions, normalise, no spurious events, multiple pollers sharing a channel |
| `internal/fatrace` | Line parser (`Parse`), circular buffer query + wrap, window boundary, path prefix filtering |
| `internal/docker` | cgroup v1 and v2 parsing, non-container lines return empty string |
| `internal/ingest` | Each POST/GET method sends correct JSON to correct path; `WakePayload` with attributions array; `ConfigResponse` includes `PingIntervalSeconds` |
| `internal/inventory` | smartctl JSON parsing with fixture data |
| `internal/discover` | Synthetic `/sys/block` tree; rotational vs non-rotational |

### Web server — `bun test` (run from `web/` directory)

Each test creates a fresh `openMemoryDb()` with schema applied. Routes are pure functions receiving `db` and `stream` as parameters.

| File | What's tested |
|---|---|
| `routes/ingest.test.ts` | All ingest endpoints write correct rows; disk membership lifecycle (path reassignment, pool change); wake attributions in wake_attributions table; ping writes to daemon_status; config returns ping_interval_seconds; SSE events emitted; auth middleware |
| `routes/api.test.ts` | Disks endpoint joins pool_memberships; events returns primary attribution; stats top_waker_7d uses wake_attributions; daemon reads daemon_status; config patch roundtrip; device label update |

### Frontend — `vitest` (run from `frontend/` directory as `bun run vitest run`)

| File | What's tested |
|---|---|
| `components/DriveCard.test.tsx` | Tier badge, time formatting, wake count, label fallback |
| `components/EventLog.test.tsx` | Row render, empty state, filter by container name, filter by non-containerised process (smbd), empty state after filter |
| `hooks/useEventStream.test.ts` | State/wake handlers called; null container_name for system processes; unmount closes EventSource |

---

## Key design decisions

**Why no shared SQLite between daemon and web server?**
Revised from original plan: daemon is a pure HTTP sensor, web server owns the DB entirely. Eliminates concurrent-write races, keeps daemon dependency-free.

**Why Go for the daemon?**
Long-running process, goroutine-per-drive concurrency, shells out to `smartctl` and `fatrace`, static binary.

**Why Bun + Hono?**
Built-in SQLite (`Bun.sqlite`) means no CGo or native addon compilation in Docker. Fast startup.

**Why Vite + React?**
Dashboard has live-updating cards, timeline charts — enough interactive state to justify a component model. Built output bundled into web container at Docker build time.

**Why SSE instead of WebSockets?**
Browser only receives updates, never sends them. SSE is one-way, simpler, native browser reconnection.

**Why `process_name` and `container_name` are separate fields?**
fatrace outputs the binary name (e.g. `php-fpm`), which is unrecognisable without context. The container name (e.g. `nextcloud`) is what users know. Many containerised processes have generic names (`python3` for Home Assistant, `php-fpm` for Nextcloud). The daemon resolves both; the API exposes both; the frontend prefers `container_name` when non-null.
