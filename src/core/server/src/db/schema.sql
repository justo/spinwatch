-- SpinWatch schema, applied whole as migration 001 (db/migrations.ts).
--
-- This is migrations 1-31 squashed, done once the only live instance was
-- rebuilt from empty. Do NOT edit it for a change made after that: a deployed
-- DB only reaches a new shape through a migration.
--
-- Foreign keys are ON via PRAGMA in db/index.ts; SQLite doesn't enforce them
-- by default.


-- One row per physical drive, kept for the life of the hardware. NULL serials
-- are distinct under UNIQUE, so serial-less drives get separate rows and
-- registerDisk falls back to matching on device path.
-- vdev_* is the probe's current reading, overwritten each tick — '' means no
-- reading yet, which the UI treats as ONLINE. History is vdev_state_history.
CREATE TABLE IF NOT EXISTS disks (
  id           INTEGER PRIMARY KEY,
  serial       TEXT UNIQUE,                     -- smartctl serial_number
  model        TEXT,
  spec_id      TEXT NOT NULL DEFAULT 'generic', -- matched DriveSpec (@spinwatch/hdddb)
  label        TEXT,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen_at INTEGER,
  vdev_state   TEXT NOT NULL DEFAULT '',
  vdev_note    TEXT NOT NULL DEFAULT '',
  vdev_read    INTEGER NOT NULL DEFAULT 0,
  vdev_write   INTEGER NOT NULL DEFAULT 0,
  vdev_cksum   INTEGER NOT NULL DEFAULT 0
);


-- Which pool a disk was in, and on which path, over time. One open row
-- (left_at IS NULL) means currently active.
CREATE TABLE IF NOT EXISTS pool_memberships (
  id        INTEGER PRIMARY KEY,
  disk_id   INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
  pool      TEXT NOT NULL DEFAULT '',  -- '' means unknown
  device    TEXT NOT NULL,
  joined_at INTEGER NOT NULL DEFAULT (unixepoch()),
  left_at   INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_membership
  ON pool_memberships(disk_id) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_memberships_by_pool
  ON pool_memberships(pool, joined_at DESC);
CREATE INDEX IF NOT EXISTS idx_memberships_by_device
  ON pool_memberships(device) WHERE left_at IS NULL;
-- Without this, a new drive on a departed one's path left two open rows and
-- getDiskIdByDevice chose between them silently (#60).
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_active_membership_per_device
  ON pool_memberships(device) WHERE left_at IS NULL;


-- Transition log: one row per state change, not per poll. Keyed by disk_id so
-- history follows the drive across pools.
CREATE TABLE IF NOT EXISTS disk_states (
  id          INTEGER PRIMARY KEY,
  disk_id     INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
  raw_state   TEXT NOT NULL,  -- verbatim from smctl: "IDLE_A", "STANDBY_Z"
  tier        TEXT NOT NULL CHECK(tier IN ('spinning', 'low_power', 'sleep', 'unreadable')),
  recorded_at INTEGER NOT NULL,
  checked_at  INTEGER  -- reliable eBPF power observation in Unix milliseconds
);
CREATE INDEX IF NOT EXISTS idx_disk_states_lookup
  ON disk_states(disk_id, recorded_at DESC);


-- disks.vdev_* is cleared when a drive leaves its pool, erasing the record of
-- it degrading at the moment that becomes evidence. A counter moving counts as
-- a change here, not just the state string (#209).
CREATE TABLE IF NOT EXISTS vdev_state_history (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  disk_id     INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
  pool        TEXT    NOT NULL DEFAULT '',
  state       TEXT    NOT NULL,
  note        TEXT    NOT NULL DEFAULT '',
  vdev_read   INTEGER NOT NULL DEFAULT 0,
  vdev_write  INTEGER NOT NULL DEFAULT 0,
  vdev_cksum  INTEGER NOT NULL DEFAULT 0,
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vdev_history_lookup
  ON vdev_state_history(disk_id, recorded_at DESC);


-- One row per *pool* wake, not per drive: a file event maps to a pool, never
-- to a drive, since ZFS doesn't say where an I/O lands (#23). Members are in
-- wake_event_disks.
CREATE TABLE IF NOT EXISTS wake_events (
  id       INTEGER PRIMARY KEY,
  woken_at INTEGER NOT NULL,
  pool     TEXT NOT NULL DEFAULT '',
  attribution_status TEXT CHECK(attribution_status IN ('confirmed', 'unavailable', 'unresolved'))
);
CREATE INDEX IF NOT EXISTS idx_wake_events_woken
  ON wake_events(woken_at DESC);


-- Which drives woke, and what each did once awake (/proc/diskstats, #302).
CREATE TABLE IF NOT EXISTS wake_event_disks (
  wake_event_id      INTEGER NOT NULL REFERENCES wake_events(id) ON DELETE CASCADE,
  disk_id            INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
  io_sampled         INTEGER NOT NULL DEFAULT 0,  -- 0 = not measured, which is not "no I/O"
  io_reset           INTEGER NOT NULL DEFAULT 0,  -- counters went backwards (reboot/replug)
  io_reads           INTEGER,
  io_writes          INTEGER,
  io_sectors_read    INTEGER,
  io_sectors_written INTEGER,
  io_ticks           INTEGER,
  io_window_from     INTEGER,  -- the bracket the probe used, not the one asked for
  io_window_to       INTEGER,
  PRIMARY KEY (wake_event_id, disk_id)
);
CREATE INDEX IF NOT EXISTS idx_wake_event_disks_disk
  ON wake_event_disks(disk_id);


-- One row per distinct identity, referenced by wake_attributions and
-- io_sessions, so a KB re-match touches hundreds of rows instead of millions.
-- identity_hash covers the captured fields only: the derived ones are
-- properties of a field already hashed, so hashing them could only fork an
-- identity from itself. cgroup_path is the exception — the KB matches on it.
CREATE TABLE IF NOT EXISTS attribution_identities (
  id              INTEGER PRIMARY KEY,
  identity_hash   TEXT NOT NULL UNIQUE,
  raw_process     TEXT NOT NULL DEFAULT '',
  process         TEXT NOT NULL DEFAULT '',  -- derived
  command_line    TEXT NOT NULL DEFAULT '',
  parent_process  TEXT NOT NULL DEFAULT '',
  container_id    TEXT NOT NULL DEFAULT '',
  container_name  TEXT NOT NULL DEFAULT '',
  runtime         TEXT NOT NULL DEFAULT '',
  user_id         INTEGER,
  sample_path     TEXT NOT NULL DEFAULT '',  -- derived; representative, not exhaustive
  known_cause     TEXT,                      -- KB program id, NULL = no match
  kb_fingerprint  TEXT,                      -- which KB revision decided that
  first_seen      INTEGER NOT NULL,
  last_seen       INTEGER NOT NULL,
  container_image TEXT NOT NULL DEFAULT '',  -- derived
  compose_project TEXT NOT NULL DEFAULT '',  -- derived
  compose_service TEXT NOT NULL DEFAULT '',  -- derived
  cgroup_path     TEXT NOT NULL DEFAULT ''   -- captured AND hashed (#176)
);
CREATE INDEX IF NOT EXISTS idx_identities_kb
  ON attribution_identities(kb_fingerprint);
CREATE INDEX IF NOT EXISTS idx_identities_cause
  ON attribution_identities(known_cause);


-- One row per cause observed around a wake; several per wake is normal. Only
-- 'file' rows have a process identity, so identity_id is NULL on the rest.
CREATE TABLE IF NOT EXISTS wake_attributions (
  id                INTEGER PRIMARY KEY,
  wake_event_id     INTEGER NOT NULL REFERENCES wake_events(id) ON DELETE CASCADE,
  process_name      TEXT NOT NULL,
  pid               INTEGER,  -- at time of write; may have exited
  container_id      TEXT,
  container_name    TEXT,
  pool              TEXT NOT NULL,
  write_count       INTEGER NOT NULL,
  first_event_at    INTEGER NOT NULL,
  last_event_at     INTEGER NOT NULL,
  -- high: last event <=2s before the wake; medium: within the window;
  -- low: at its edge; unknown: no clear signal.
  confidence        TEXT NOT NULL DEFAULT 'unknown'
    CHECK(confidence IN ('high', 'medium', 'low', 'unknown')),
  read_count        INTEGER NOT NULL DEFAULT 0,
  source            TEXT NOT NULL DEFAULT 'file',  -- file | disk_read | zfs | txg | journal
  raw_process_name  TEXT,     -- comm as captured, before enrichment
  enrichment_source TEXT,
  dataset           TEXT,
  score             REAL,     -- composite score behind the confidence label
  is_primary        INTEGER NOT NULL DEFAULT 0,
  detail            TEXT,     -- source-specific summary (txg bytes, journal line)
  identity_id       INTEGER REFERENCES attribution_identities(id)
);
CREATE INDEX IF NOT EXISTS idx_wake_attributions_event
  ON wake_attributions(wake_event_id);
-- queryIoSessions' woke_disk EXISTS would otherwise scan once per session row.
CREATE INDEX IF NOT EXISTS idx_wake_attributions_identity
  ON wake_attributions(pool, process_name, last_event_at) WHERE is_primary = 1;
CREATE INDEX IF NOT EXISTS idx_wake_attributions_identity_id
  ON wake_attributions(identity_id);


-- A contiguous run of I/O from one identity, coalesced across short idle gaps
-- (#84). Sized by active-identity cardinality, not I/O throughput. `open` is 1
-- until an idle gap finalizes the row.
CREATE TABLE IF NOT EXISTS io_sessions (
  id             INTEGER PRIMARY KEY,
  process_name   TEXT NOT NULL,
  container_id   TEXT NOT NULL DEFAULT '',
  container_name TEXT NOT NULL DEFAULT '',
  pool           TEXT NOT NULL DEFAULT '',
  dataset        TEXT,
  started_at     INTEGER NOT NULL,
  ended_at       INTEGER NOT NULL,
  read_count     INTEGER NOT NULL DEFAULT 0,
  write_count    INTEGER NOT NULL DEFAULT 0,
  sample_count   INTEGER NOT NULL DEFAULT 0,
  active_seconds INTEGER NOT NULL DEFAULT 0,
  open           INTEGER NOT NULL DEFAULT 1,
  identity_id    INTEGER REFERENCES attribution_identities(id),
  capture_kind   TEXT NOT NULL DEFAULT 'fanotify' CHECK(capture_kind IN ('fanotify', 'ebpf_activity', 'ebpf_io'))
);
CREATE INDEX IF NOT EXISTS idx_io_sessions_pool_started
  ON io_sessions(pool, started_at);
CREATE INDEX IF NOT EXISTS idx_io_sessions_ended
  ON io_sessions(ended_at);
CREATE INDEX IF NOT EXISTS idx_io_sessions_open
  ON io_sessions(open) WHERE open = 1;
CREATE INDEX IF NOT EXISTS idx_io_sessions_identity
  ON io_sessions(identity_id);


-- Scrub and resilver have no PID and touch no files, so fanotify never sees
-- them and io_sessions cannot hold them (#210). Merged with sessions for
-- rendering, not storage — a fake identity row would pollute a model built
-- from captured /proc facts.
CREATE TABLE IF NOT EXISTS maintenance_spans (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  pool         TEXT    NOT NULL,
  kind         TEXT    NOT NULL,
  started_at   INTEGER NOT NULL,
  ended_at     INTEGER,
  last_seen_at INTEGER NOT NULL
);
-- One open span per (pool, kind) is what the recorder's extend-or-open turns on.
CREATE UNIQUE INDEX IF NOT EXISTS idx_maintenance_open
  ON maintenance_spans(pool, kind) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_maintenance_window
  ON maintenance_spans(started_at, ended_at);


-- Time-bounded like pool_memberships, not snapshotted onto attribution rows: a
-- renamed task closes one row and opens another rather than rewriting history
-- it was never part of (#235).
CREATE TABLE IF NOT EXISTS dataset_attachments (
  id            INTEGER PRIMARY KEY,
  dataset       TEXT    NOT NULL,
  path          TEXT    NOT NULL DEFAULT '',
  type          TEXT    NOT NULL,            -- delegate title, e.g. "SMB Share"
  service       TEXT    NOT NULL DEFAULT '', -- '' when the delegate has none
  names         TEXT    NOT NULL,            -- JSON array of the operator's names
  first_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen_at  INTEGER NOT NULL DEFAULT (unixepoch()),
  retired_at    INTEGER
);
-- Re-seeing an attachment must touch last_seen_at, not mint a row.
CREATE UNIQUE INDEX IF NOT EXISTS idx_dataset_attachments_open
  ON dataset_attachments(dataset, type, service, names) WHERE retired_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_dataset_attachments_dataset
  ON dataset_attachments(dataset);


-- `key` dedups a recurring condition to one row; re-firing bumps updated_at.
-- last_declared_at is stamped on every declaration, including no-ops: the
-- engine clears only once it has been stale for a dwell window, so a condition
-- at a threshold cannot flap raise/clear/ack (#125).
CREATE TABLE IF NOT EXISTS alerts (
  id               INTEGER PRIMARY KEY,
  key              TEXT NOT NULL UNIQUE,
  rule             TEXT NOT NULL,
  severity         TEXT NOT NULL,
  title            TEXT NOT NULL,
  detail           TEXT,
  context          TEXT,
  raised_at        INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at       INTEGER NOT NULL DEFAULT (unixepoch()),
  acked_at         INTEGER,
  cleared_at       INTEGER,
  last_declared_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_alerts_active
  ON alerts(raised_at DESC) WHERE cleared_at IS NULL;


-- A KB change rewrites the label on every row referencing a re-matched
-- identity; these two are the record of that. Only transitions are stored —
-- the run row already proves everything was evaluated (#78).
CREATE TABLE IF NOT EXISTS kb_backfill_runs (
  id                   INTEGER PRIMARY KEY,
  started_at           INTEGER NOT NULL,
  finished_at          INTEGER,
  trigger              TEXT NOT NULL,  -- 'boot' | 'manual'
  from_fingerprint     TEXT,           -- NULL on the first run
  to_fingerprint       TEXT NOT NULL,
  identities_evaluated INTEGER NOT NULL DEFAULT 0,
  identities_changed   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS attribution_audit (
  id                INTEGER PRIMARY KEY,
  run_id            INTEGER REFERENCES kb_backfill_runs(id) ON DELETE CASCADE,
  identity_id       INTEGER NOT NULL REFERENCES attribution_identities(id) ON DELETE CASCADE,
  at                INTEGER NOT NULL,
  kb_fingerprint    TEXT NOT NULL,
  old_cause         TEXT,     -- NULL = was unrecognised
  new_cause         TEXT,     -- NULL = lost a match; worth noticing
  matched_signature INTEGER,
  candidates        TEXT,     -- JSON [{id,specificity}] when >1 matched
  rows_affected     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_attribution_audit_run
  ON attribution_audit(run_id);
CREATE INDEX IF NOT EXISTS idx_attribution_audit_identity
  ON attribution_audit(identity_id);

-- Hash of a program's prose only. Rewording deliberately does not trigger a
-- re-match, which is what separates "guidance updated" from "newly identified"
-- in the digest.
CREATE TABLE IF NOT EXISTS kb_program_content (
  program_id   TEXT PRIMARY KEY,
  content_hash TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_program_content_updated
  ON kb_program_content(updated_at);

-- Not in `config`, which PATCH takes arbitrary keys for: writing the current
-- fingerprint back would make needsRematch permanently false, freezing every
-- label at its present verdict.
CREATE TABLE IF NOT EXISTS kb_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);


-- Poll-loop heartbeat, single row. The name predates the daemon->web merge.
-- Separate from `config` so it stays out of /api/config.
CREATE TABLE IF NOT EXISTS daemon_status (
  id        INTEGER PRIMARY KEY CHECK(id = 1),
  last_ping INTEGER NOT NULL
);

-- Each poll-loop lifetime, so the timeline can tell "held one state" from
-- "daemon was down" (#61). A hard kill leaves ended_at NULL and coverage ends
-- at last_seen_at.
CREATE TABLE IF NOT EXISTS daemon_sessions (
  id           INTEGER PRIMARY KEY,
  started_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen_at INTEGER NOT NULL DEFAULT (unixepoch()),
  ended_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_daemon_sessions_time
  ON daemon_sessions(started_at);


-- User-editable settings, read by the poll loop each tick.
CREATE TABLE IF NOT EXISTS config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

INSERT OR IGNORE INTO config (key, value) VALUES
  ('poll_interval_seconds',              '30'),
  ('ping_interval_seconds',              '5'),
  ('fatrace_enabled',                    'true'),
  ('retention_days',                     '0'),     -- 0 = keep forever
  ('attribution_window_seconds',         '90'),    -- fatrace lookback
  ('attribution_high_threshold_seconds', '2'),
  ('continuous_attribution_enabled',     'true'),
  ('continuous_sample_interval_seconds', '10'),
  ('session_gap_seconds',                '120'),
  ('continuous_retention_days',          '7');     -- denser than wakes


-- The four below are deliberately not in `config`, which GET /api/config
-- serves wholesale and PATCH takes arbitrary keys for.

-- Minted on first boot so sessions survive redeploys without AUTH_SECRET.
CREATE TABLE IF NOT EXISTS auth_state (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- AUTH_USERNAME/AUTH_PASSWORD are first-boot seeds that create this row (#243).
CREATE TABLE IF NOT EXISTS admin_account (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  username      TEXT    NOT NULL,
  password_hash TEXT    NOT NULL,
  created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at    INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Only a SHA-256 hash is stored; `prefix` exists so the UI can name a key.
CREATE TABLE IF NOT EXISTS api_keys (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  key_hash     TEXT NOT NULL,
  created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
  last_used_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_api_keys_hash
  ON api_keys(key_hash);

-- Stored recoverably because core replays the key to the probe on every
-- reconnect (#242). revision is a counter, not updated_at: unixepoch() cannot
-- separate two saves in one second.
CREATE TABLE IF NOT EXISTS platform_credential (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  host            TEXT    NOT NULL,
  username        TEXT    NOT NULL,
  api_key         TEXT    NOT NULL,
  tls_skip_verify INTEGER NOT NULL DEFAULT 1,
  auth_mechanism  TEXT    NOT NULL DEFAULT 'auto',
  updated_at      INTEGER NOT NULL DEFAULT (unixepoch()),
  revision        INTEGER NOT NULL DEFAULT 1
);
