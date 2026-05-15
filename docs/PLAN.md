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

## Remaining

### Phase 5 - Data capture validation
- [ ] Run the application for a while to flesh out the DB, then review it for details.

### Phase 6 — Frontend overhaul
- [ ] Define app's pages and navigation structure
- [ ] Redesign homepage
- [ ] Implement Claude Design designs
- [ ] Create robust interactive timeline component
- [ ] Settings UI — page to edit config values (`poll_interval_seconds`, `fatrace_enabled`, `retention_days`, `attribution_window_seconds`) backed by the existing `GET/PUT /api/config` endpoint

### Phase 7 — HDD power mode support DB
Replace hand-maintained `web/src/specs.ts` with a checked-in `web/src/drivedb.yaml` seeded from smartctl's `drivedb.h`. Includes a one-time seed script and a periodic sync/diff script to surface upstream changes for review. See `docs/SPECS-BUILDTIME-DB.md` for the full spec.

### Phase 8 — Polish
- [ ] Notifications — webhook (ntfy.sh, Pushover) on unexpected wakes
- [ ] SMART health overlay — load cycle count trend on drive detail page
- [ ] Export — CSV/JSON of wake events for a date range
- [ ] Expected wake schedule — mark known-active windows; suppress alerts during backups etc.
- [ ] **Platform compatibility check** — probe validates all required commands and versions at startup (smartctl, blkid, zfs ≥ 2.3.2, zpool, fanotify kernel support). Results surface via `/health`. Web shows a prominent warning UI if probe is unreachable or reports compat failures — the UI still loads to display these diagnostics even with no probe running. Document minimum supported versions in REQUIREMENTS.md (TrueNAS Scale ≥ 25.04 / OpenZFS ≥ 2.3.2; 24.10 shipped a pre-stable 2.3 snapshot so JSON flags may be absent).

### Phase 1000 — Release prep
- [ ] Scrub sensitive data from repo history — pool names, hostnames, serials, and app names from the developer's NAS appear in historical commits. Requires rewriting history (e.g. `git filter-repo`). Coordinate with any forks/clones before force-pushing.
- [ ] TrueNAS catalog submission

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
