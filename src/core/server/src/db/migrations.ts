import { Database } from 'bun:sqlite';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// Ordered, idempotent migrations applied on boot. Each id is recorded in
// `schema_migrations` once it runs, so it never runs twice.
//
// Migrations 1–31 were squashed into schema.sql once the single live instance
// was rebuilt from empty, so the stepwise path had nothing left to upgrade.
// That is a one-time move, not a habit: once this build is deployed, a schema
// change has to be reachable from the shape already on disk.
//
// Rules for adding a migration:
//   • Append a new entry with the next id — never edit, reorder, or remove a
//     migration that has already shipped. Ids are claimed, never reused: two
//     migrations sharing an id means the second is skipped forever on any DB
//     that applied the first.
//   • Make `up` idempotent. Guard ALTERs with hasColumn(), use
//     CREATE … IF NOT EXISTS / INSERT OR IGNORE, and scope UPDATEs.
//   • Give each index a distinct name. CREATE INDEX IF NOT EXISTS on a name
//     that already exists is a silent no-op, whatever columns it names — that
//     is how #78's index on wake_attributions(identity_id) was lost for 14
//     migrations.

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
