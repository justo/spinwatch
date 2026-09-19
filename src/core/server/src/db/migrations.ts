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
