import { Database } from 'bun:sqlite';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// Ordered, idempotent migrations applied on boot, each id recorded in
// `schema_migrations` so it never runs twice.
//
// Migrations 1-31 are squashed into schema.sql; that was a one-time move, made
// while the only live instance was being rebuilt from empty. Append new ones
// here — never edit or reuse a shipped id, and guard every `up` so it is
// idempotent. Index names must be distinct: CREATE INDEX IF NOT EXISTS on an
// existing name is a silent no-op whatever columns it names, which is how
// #78's index on wake_attributions(identity_id) was lost.

export type Migration = {
	id: number;
	name: string;
	up: (db: Database) => void;
};

export const migrations: Migration[] = [
	{
		id: 1,
		name: 'initial schema',
		up(db) {
			const schema = readFileSync(resolve(import.meta.dir, 'schema.sql'), 'utf8');
			db.exec(schema);
		},
	},
	{
		id: 2,
		name: 'scheduled task registry (#236)',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS scheduled_tasks (
          id             INTEGER PRIMARY KEY,
          kind           TEXT    NOT NULL,
          task_id        INTEGER NOT NULL,
          name           TEXT    NOT NULL DEFAULT '',
          pool           TEXT    NOT NULL DEFAULT '',
          datasets       TEXT    NOT NULL DEFAULT '[]',
          command        TEXT    NOT NULL DEFAULT '',
          threshold_days INTEGER,
          schedule       TEXT    NOT NULL,
          timezone       TEXT    NOT NULL,
          fingerprint    TEXT    NOT NULL,
          first_seen_at  INTEGER NOT NULL,
          last_seen_at   INTEGER NOT NULL,
          retired_at     INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_scheduled_tasks_open
          ON scheduled_tasks(kind, task_id, fingerprint) WHERE retired_at IS NULL;
      `);
		},
	},
	{
		id: 3,
		name: 'middleware jobs (#237)',
		up(db) {
			db.exec(`
        CREATE TABLE IF NOT EXISTS middleware_jobs (
          id             INTEGER PRIMARY KEY,
          job_id         INTEGER NOT NULL,
          method         TEXT    NOT NULL,
          kind           TEXT    NOT NULL,
          pool           TEXT,
          task_id        INTEGER,
          description    TEXT    NOT NULL DEFAULT '',
          state          TEXT    NOT NULL,
          started_at     INTEGER NOT NULL,
          finished_at    INTEGER,
          initiator_type TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_middleware_jobs_identity
          ON middleware_jobs(job_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_middleware_jobs_started
          ON middleware_jobs(started_at);
      `);
		},
	},
	{
		id: 4,
		name: 'primary attributions by window (#169)',
		up(db) {
			db.exec(`
        CREATE INDEX IF NOT EXISTS idx_wake_attributions_primary_window
          ON wake_attributions(pool, last_event_at) WHERE is_primary = 1;
      `);
		},
	},
	{
		id: 5,
		name: 'configured HDD Standby per disk (#291)',
		up(db) {
			const columns = db.prepare('PRAGMA table_info(disks)').all() as { name: string }[];
			if (!columns.some(c => c.name === 'hdd_standby')) db.exec('ALTER TABLE disks ADD COLUMN hdd_standby TEXT');
		},
	},
	{
		id: 6,
		name: 'alert subject and surface (#291)',
		up(db) {
			const columns = new Set((db.prepare('PRAGMA table_info(alerts)').all() as { name: string }[]).map(c => c.name));
			if (!columns.has('disk_id')) db.exec('ALTER TABLE alerts ADD COLUMN disk_id INTEGER');
			if (!columns.has('pool')) db.exec('ALTER TABLE alerts ADD COLUMN pool TEXT');
			if (!columns.has('surface')) db.exec("ALTER TABLE alerts ADD COLUMN surface TEXT NOT NULL DEFAULT 'global'");
		},
	},
	{
		id: 7,
		name: 'configured APM level and platter quiet spans (#226)',
		up(db) {
			const columns = db.prepare('PRAGMA table_info(disks)').all() as { name: string }[];
			if (!columns.some(c => c.name === 'adv_power_mgmt')) db.exec('ALTER TABLE disks ADD COLUMN adv_power_mgmt TEXT');
			// Each tick's /proc/diskstats delta per drive, coalesced into runs. Time
			// in neither kind was not sampled, which is not quiet.
			db.exec(`
        CREATE TABLE IF NOT EXISTS platter_spans (
          id         INTEGER PRIMARY KEY,
          disk_id    INTEGER NOT NULL REFERENCES disks(id) ON DELETE CASCADE,
          kind       TEXT    NOT NULL CHECK(kind IN ('busy', 'quiet')),
          started_at INTEGER NOT NULL,
          ended_at   INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_platter_spans_disk
          ON platter_spans(disk_id, ended_at DESC);
      `);
		},
	},
];

// runMigrations applies every migration not yet recorded in schema_migrations,
// in ascending id order, each in its own transaction so a failure leaves the DB
// at the last successfully-applied migration.
export function runMigrations(db: Database, defs: Migration[] = migrations): void {
	db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL DEFAULT (unixepoch())
    )
  `);
	const applied = new Set((db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[]).map(r => r.id));
	const pending = defs.filter(m => !applied.has(m.id)).sort((a, b) => a.id - b.id);
	for (const m of pending) {
		db.transaction(() => {
			m.up(db);
			db.prepare('INSERT INTO schema_migrations (id, name) VALUES (?, ?)').run(m.id, m.name);
		})();
	}
}
