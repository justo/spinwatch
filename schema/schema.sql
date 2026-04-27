CREATE TABLE IF NOT EXISTS disks (
  id         INTEGER PRIMARY KEY,
  device     TEXT NOT NULL UNIQUE,
  label      TEXT,
  pool       TEXT,
  model      TEXT,
  serial     TEXT,
  spec_id    TEXT,
  watched    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS disk_states (
  id          INTEGER PRIMARY KEY,
  disk_id     INTEGER NOT NULL REFERENCES disks(id),
  raw_state   TEXT NOT NULL,
  tier        TEXT NOT NULL CHECK(tier IN ('spinning','low_power','sleep')),
  recorded_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_disk_states_disk_time ON disk_states(disk_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS wake_events (
  id                     INTEGER PRIMARY KEY,
  disk_id                INTEGER NOT NULL REFERENCES disks(id),
  woken_at               INTEGER NOT NULL,
  waker_pid              INTEGER,
  waker_process          TEXT,
  waker_path             TEXT,
  container_id           TEXT,
  container_name         TEXT,
  attribution_confidence TEXT CHECK(attribution_confidence IN ('high','medium','low','unknown'))
);
CREATE INDEX IF NOT EXISTS idx_wake_events_disk_time ON wake_events(disk_id, woken_at DESC);

CREATE TABLE IF NOT EXISTS load_cycles (
  id          INTEGER PRIMARY KEY,
  disk_id     INTEGER NOT NULL REFERENCES disks(id),
  count       INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS config (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO config VALUES
  ('poll_interval_seconds',      '30',   unixepoch()),
  ('fatrace_enabled',            'true', unixepoch()),
  ('retention_days',             '90',   unixepoch()),
  ('attribution_window_seconds', '5',    unixepoch());
