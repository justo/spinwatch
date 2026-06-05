-- ─────────────────────────────────────────────────────────────────────────────
-- SpinWatch schema
--
-- This file is migration 001 — the frozen v1 baseline. It is applied as-is by
-- the migration framework (db/migrations.ts) on boot. Do NOT edit it for new
-- schema changes; add a new migration in db/migrations.ts instead. Foreign keys
-- are ON via `PRAGMA foreign_keys = ON` in db/index.ts (SQLite doesn't enforce
-- them by default).
--
-- Design principles:
--   • A "disk" is the physical hardware, identified by serial number. It
--     persists forever — we never delete disk rows in normal operation.
--   • A "pool membership" is a period during which a disk was active in a
--     pool, with a specific /dev/sdX path. When a disk moves pools, we
--     close the old membership and open a new one. The disk row is unchanged.
--   • All time-series data (states, wakes) is keyed by disk_id
--     so it survives pool changes and persists for the life of the disk.
--   • Wake attribution is split: one wake_events row per drive wake, plus
--     N wake_attributions rows for the processes observed writing at the time.
-- ─────────────────────────────────────────────────────────────────────────────


-- ── Physical drives ──────────────────────────────────────────────────────────
-- One row per unique piece of hardware. Identified by serial number.
-- A disk is "currently active" iff it has an open pool_memberships row
-- (left_at IS NULL). The active flag is derived, not stored.
--
-- NULL serials are allowed — some drives don't report one. NULLs are distinct
-- under UNIQUE in SQLite, so two drives with no serial get separate rows.
-- The registration logic (registerDisk in db/index.ts) falls back to
-- matching by current device path when serial is NULL.
CREATE TABLE IF NOT EXISTS disks (
  id         INTEGER PRIMARY KEY,
  serial     TEXT UNIQUE,                     -- smartctl serial_number; NULL if not reported
  model      TEXT,                            -- smartctl model_name
  spec_id    TEXT NOT NULL DEFAULT 'generic', -- DriveSpec.match regex for matched spec (@spinwatch/hdddb)
  label      TEXT,                            -- user-assigned display name
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);


-- ── Pool membership history ──────────────────────────────────────────────────
-- Tracks which pool each disk was in, and which device path it had,
-- over time. One open row (left_at IS NULL) means the disk is currently
-- active in that pool with that device path.
--
-- Lifecycle:
--   • Disk first seen → INSERT with joined_at=now, left_at=NULL
--   • Device path changes (/dev/sdb → /dev/sdc on reboot) → UPDATE device on open row
--   • Pool reassignment → UPDATE left_at=now on old row; INSERT new open row
--   • Disk retired → UPDATE left_at=now on open row (no replacement)
--
-- The partial unique index enforces: a disk can have at most one open
-- membership at a time.
CREATE TABLE IF NOT EXISTS pool_memberships (
  id        INTEGER PRIMARY KEY,
  disk_id   INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
  pool      TEXT NOT NULL DEFAULT '',         -- '' means pool unknown
  device    TEXT NOT NULL,                    -- /dev/sdb as of this membership
  joined_at INTEGER NOT NULL DEFAULT (unixepoch()),
  left_at   INTEGER                           -- NULL = currently active
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_membership
  ON pool_memberships(disk_id) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_memberships_by_pool
  ON pool_memberships(pool, joined_at DESC);
CREATE INDEX IF NOT EXISTS idx_memberships_by_device
  ON pool_memberships(device) WHERE left_at IS NULL;


-- ── Power state time-series ──────────────────────────────────────────────────
-- Transition log: one row per state change, NOT one per poll.
-- Tied to disk_id (physical hardware) so history follows the drive
-- across pool reassignments. To recover the pool context for any state
-- record, join with pool_memberships on disk_id and time range.
CREATE TABLE IF NOT EXISTS disk_states (
  id          INTEGER PRIMARY KEY,
  disk_id     INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
  raw_state   TEXT NOT NULL,                  -- verbatim from smctl: "IDLE_A", "STANDBY_Z", etc.
  tier        TEXT NOT NULL CHECK(tier IN ('spinning', 'low_power', 'sleep')),
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_disk_states_lookup
  ON disk_states(disk_id, recorded_at DESC);


-- ── Wake events ──────────────────────────────────────────────────────────────
-- One row per drive wake (sleep → spinning transition).
-- This is the observable event. Attribution detail lives in wake_attributions.
-- power_on_hours and load_cycle_count are SMART attrs 9 and 193 captured at
-- wake time to validate our own recording accuracy over time.
CREATE TABLE IF NOT EXISTS wake_events (
  id               INTEGER PRIMARY KEY,
  disk_id          INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
  woken_at         INTEGER NOT NULL,
  power_on_hours   INTEGER,              -- SMART attr 9; NULL if drive was asleep at read time
  load_cycle_count INTEGER               -- SMART attr 193; NULL if drive was asleep at read time
);
CREATE INDEX IF NOT EXISTS idx_wake_events_lookup
  ON wake_events(disk_id, woken_at DESC);


-- ── Wake attribution ─────────────────────────────────────────────────────────
-- One row per process observed writing to the pool in the ±window around
-- a wake event. Multiple rows per wake_event are normal (several processes
-- may have been writing). Aggregated from fatrace events at the time of
-- the wake — the daemon never persists raw fatrace data.
--
-- confidence:
--   high   — last write ≤2s before wake (very likely cause)
--   medium — last write within attribution window (probable cause)
--   low    — at the edge of the window (possible cause)
--   unknown — no clear signal
CREATE TABLE IF NOT EXISTS wake_attributions (
  id             INTEGER PRIMARY KEY,
  wake_event_id  INTEGER NOT NULL REFERENCES wake_events(id) ON DELETE CASCADE,
  process_name   TEXT NOT NULL,                -- e.g. 'smbd', 'rsync', 'php-fpm', 'myapp'
  pid            INTEGER,                      -- PID at time of write (may have exited)
  container_id   TEXT,                         -- Docker container id, if the PID was in one
  container_name TEXT,                         -- resolved Docker container name
  pool           TEXT NOT NULL,                -- pool the writes were targeting
  write_count    INTEGER NOT NULL,             -- how many writes observed in the window
  first_write_at INTEGER NOT NULL,             -- timestamp of earliest write in window
  last_write_at  INTEGER NOT NULL,             -- timestamp of latest write (closest to wake)
  confidence     TEXT NOT NULL DEFAULT 'unknown'
    CHECK(confidence IN ('high', 'medium', 'low', 'unknown'))
);
CREATE INDEX IF NOT EXISTS idx_wake_attributions_event
  ON wake_attributions(wake_event_id);


-- ── Poll-loop liveness ───────────────────────────────────────────────────────
-- Single-row table (CHECK enforces id=1). Stamped on every heartbeat tick of
-- the web server's in-process poll loop. The table name is historical — it
-- predates the daemon→web merge and is kept to avoid a schema migration.
-- Kept separate from `config` because heartbeat is operational state, not
-- a user-editable setting — putting it in config would pollute /api/config.
CREATE TABLE IF NOT EXISTS daemon_status (
  id        INTEGER PRIMARY KEY CHECK(id = 1),
  last_ping INTEGER NOT NULL
);


-- ── Application configuration ────────────────────────────────────────────────
-- Key/value store for user-editable settings.
-- The poll loop reads these directly each tick — no /ingest/config round-trip.
CREATE TABLE IF NOT EXISTS config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT OR IGNORE INTO config (key, value) VALUES
  ('poll_interval_seconds',      '30'),    -- how often each drive's state is polled
  ('ping_interval_seconds',      '5'),     -- how often the poll loop stamps daemon_status.last_ping
  ('fatrace_enabled',            'true'),  -- whether wake attribution is attempted
  ('retention_days',             '0'),     -- how long disk_states/wake_events are kept; 0 = keep forever
  ('attribution_window_seconds', '90'),    -- fatrace lookback window for wake attribution
  ('smart_attrs_on_wake',        'false'); -- capture SMART attrs 9/193 on wake
