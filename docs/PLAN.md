# SpinWatch — Status

## What's built

| Phase | Focus | Status |
|---|---|---|
| 0 | Scaffold — repo, schema, Docker Compose | ✅ |
| 1 | Probe — smartctl, fanotify, blkid/zfs pool discovery, HTTP API | ✅ |
| 2 | Web — in-process poll loop, SQLite, wake attribution, REST/SSE | ✅ |
| 3 | Frontend — drive cards, state timeline, SSE | ✅ |
| 4 | Docker packaging + TrueNAS deployment | ✅ |

Running live on TrueNAS Scale 25.x with 5 drives.

---

## Road to v1.0

Remaining work lives as GitHub issues grouped into seven milestones. The milestone
pages are the live status — this section is the map.
Browse all: <https://github.com/justo/spinwatch/milestones>

### 1. [Foundations & CI](https://github.com/justo/spinwatch/milestone/1)
The engineering floor everything else stands on: a CI pipeline (#28) building, testing,
and linting all three packages, plus a DB schema migration framework (#29) so live
databases can evolve safely. Also folds in poller tests (#4), live NAS integration
tests (#5), the host-command boundary (#15), and oapi-codegen drift gating (#26).
**P0:** #28, #29.

### 2. [Data Correctness](https://github.com/justo/spinwatch/milestone/2)
Make the captured data trustworthy: a live DB capture review (#30), per-pool wake
events instead of per-drive (#23, depends on the #29 migration framework), and
event-driven mount detection, so dataset mounts are picked up without a restart (#24).

### 3. [Production Hardening](https://github.com/justo/spinwatch/milestone/3)
What it takes to expose the app safely: web/API authentication (#31 — port 7070
currently has none yet can edit config and spin drives down), enforced data retention
(#32 — `retention_days` exists but nothing prunes), a startup platform-compatibility
check surfaced via `/health` (#33), web observability + SQLite backup guidance (#34),
and runtime probe log-level changes (#25).
**P0:** #31, #32.

### 4. [Frontend Overhaul](https://github.com/justo/spinwatch/milestone/4)
Define the page/navigation structure and implement the agreed designs (#35), build the
interactive timeline (#13), add a Settings UI backed by the config API (#36), and a
SMART load-cycle health overlay on the drive detail page (#37).

### 5. [Features & Polish](https://github.com/justo/spinwatch/milestone/5)
Notifications on unexpected wakes (#38), wake-event export (#39), an expected-wake
schedule to suppress alerts during known-active windows (#40), and per-drive EPC timer
display/config (#20).

### 6. [Drive Intelligence (HDDDB)](https://github.com/justo/spinwatch/milestone/6)
Replace hand-maintained specs with a seeded drive database: a seed script importing
model patterns from smartmontools' `drivedb.h` (#19), runtime drive discovery probing
EPC/APM support (#17), and community submission of discovered profiles (#18). See
`docs/SPECS-BUILDTIME-DB.md` for the spec.

### 7. [v1.0 — Public Release](https://github.com/justo/spinwatch/milestone/7)
The release gate: scrub real identifiers from working-tree docs (#41), scrub sensitive
data from git history (#42), adopt versioning/changelog/tagging (#43), and submit to the
TrueNAS app catalog (#44).

---

## Database schema

See `schema/schema.sql`. Applied by the web server on startup.

### Design decisions

**Physical identity vs. pool membership are separate.** `disks` is keyed by serial number. `pool_memberships` tracks which pool and `/dev/sdX` path each disk has, over time. All time-series data (`disk_states`, `wake_events`) survives pool changes and reboots.

**Wake attribution is split.** `wake_events` has one row per wake. `wake_attributions` has N rows — one per distinct process observed writing in the window. The API returns the highest-confidence attribution inlined on each event.

**`daemon_status` is the poll-loop heartbeat.** Stamped on every tick by the web container's poll loop. The table name predates the daemon→web merge and is kept to avoid a migration.

### Tables

| Table | Purpose |
|---|---|
| `disks` | Physical hardware — serial, model, label |
| `pool_memberships` | Disk ↔ pool ↔ device path, time-bounded |
| `disk_states` | Power state transitions |
| `wake_events` | One row per drive wake |
| `wake_attributions` | One row per process per wake |
| `daemon_status` | Poll-loop liveness heartbeat (single row) |
| `config` | User-editable settings |
