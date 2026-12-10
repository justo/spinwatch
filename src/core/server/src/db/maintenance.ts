// Whole-database maintenance: export, import and reset. Two rules hold
// everywhere in this file, and the `src/db/maintenance.ts` row in
// src/core/server/AGENTS.md has the rest:
//
//   • `auth_state` and `platform_credential` are never read from an imported
//     file and never cleared by a reset — a crafted backup would otherwise
//     plant a signing secret, or a middleware host, its author chose.
//   • A restore runs through the *live* Database handle, never by swapping the
//     file: the poll loop, the SSE stream and every route hold that handle and
//     would be left on a deleted inode.
//
// bun:sqlite is synchronous and the server single-threaded, so an import or
// reset runs to completion without the poll loop interleaving.

import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { migrations, runMigrations, unknownMigrationIds } from './migrations';
import { prepareDatabaseFile } from './files';
import { forgetIdentityIds } from './identities';
import { reconcileOpenIoSessions } from './index';

// Preserve live credentials: a backup must not plant a known token or revive a
// revoked one (#490), and the restoring operator must stay signed in.
const IMPORT_PRESERVED = new Set([
	'auth_state',
	'admin_account',
	'api_keys',
	'sessions',
	'platform_credential',
	'remedy_write_credential',
	'remedy_managed',
	'schema_migrations',
]);

// An export leaves out every table an import refuses to read: keys, the signing
// secret and the admin's hash could only leak from a file nothing restores them from.
export const EXPORT_OMITTED = [...IMPORT_PRESERVED].filter(t => t !== 'schema_migrations');

// A reset is "start over", so both credentials go with it and the app returns
// to first-run setup (#243). `auth_state` still survives: it is the signing
// secret core mints itself, not something an operator supplied.
const RESET_PRESERVED = new Set(['auth_state', 'schema_migrations']);

const SQLITE_MAGIC = 'SQLite format 3\0';

const KEEP_BACKUPS = 5;

export type BackupInfo = { path: string; bytes: number };

// Thrown when the *uploaded file* is the problem — wrong format, wrong schema,
// missing a table. Callers map this to a 4xx and show the message; anything else
// escaping this module is a server fault whose message may name internal paths.
export class InvalidBackupError extends Error {}

// A payload recording a migration beyond this was written by a NEWER SpinWatch:
// its schema may hold columns this build cannot read, so importing it would
// silently discard them. Refuse instead (same stance as #192).
export function maxKnownMigrationId(): number {
	return migrations.reduce((max, m) => Math.max(max, m.id), 0);
}

// Null for in-memory databases (tests), which have no directory to back up into.
function databaseDir(db: Database): string | null {
	const file = db.filename;
	if (!file || file === ':memory:') return null;
	return dirname(file);
}

function dataTables(db: Database, preserved: Set<string>, schema: 'main' | 'src' = 'main'): string[] {
	const rows = db
		.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
		.all() as { name: string }[];
	return rows.map(r => r.name).filter(n => !preserved.has(n));
}

function columnsOf(db: Database, schema: string, table: string): string[] {
	const rows = db.prepare(`PRAGMA ${schema}.table_info("${table}")`).all() as { name: string }[];
	return rows.map(r => r.name);
}

// Writes a consistent snapshot of `db` to `destPath`.
//
// VACUUM INTO rather than a file copy: it holds a read transaction throughout,
// so the output is coherent even while the poll loop writes. Copying the file
// races the WAL and can yield a torn image that only fails later, on restore.
export function snapshotTo(db: Database, destPath: string): number {
	if (existsSync(destPath)) unlinkSync(destPath);
	prepareDatabaseFile(destPath);
	db.exec(`VACUUM INTO ${JSON.stringify(destPath)}`);
	return statSync(destPath).size;
}

// The downloadable copy. The VACUUM after the deletes rebuilds the file, so the
// removed rows leave nothing behind in free pages.
export function exportTo(db: Database, destPath: string): number {
	snapshotTo(db, destPath);
	const copy = new Database(destPath);
	try {
		const present = new Set(
			(copy.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name),
		);
		for (const t of EXPORT_OMITTED) if (present.has(t)) copy.run(`DELETE FROM ${t}`);
		copy.run('VACUUM');
	} finally {
		copy.close();
	}
	return statSync(destPath).size;
}

// Safety copy into `backups/` next to the live DB, pruned to KEEP_BACKUPS.
//
// Failure here is deliberately fatal to the caller: if we cannot take a backup,
// we do not proceed with the thing the backup exists to undo.
export function backupDatabase(db: Database, reason: string): BackupInfo | null {
	const dir = databaseDir(db);
	if (!dir) return null;

	const backupDir = join(dir, 'backups');
	mkdirSync(backupDir, { recursive: true, mode: 0o700 });
	chmodSync(backupDir, 0o700);

	// Timestamp before reason so a lexicographic sort is a chronological one.
	// Reason-first sorted every `pre-import` ahead of every `pre-reset` regardless
	// of age, and the prune below deleted the copy it had just written.
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const path = join(backupDir, `spinwatch-${stamp}-${reason}.db`);
	const bytes = snapshotTo(db, path);

	// Only our own auto-backups — an operator's file parked here is left alone.
	const mine = readdirSync(backupDir)
		.filter(f => f.startsWith('spinwatch-') && f.endsWith('.db'))
		.map(f => join(backupDir, f))
		.sort();
	for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_BACKUPS))) {
		try {
			unlinkSync(old);
		} catch {
			// Not a reason to fail the operation.
		}
	}

	return { path, bytes };
}

export type InspectResult = { ok: true; migrationId: number; tables: number } | { ok: false; reason: string };

// Cheapest check first. Every failure is a caller error (wrong file), not a bug.
export function inspectBackupFile(path: string): InspectResult {
	let size = 0;
	try {
		size = statSync(path).size;
	} catch {
		return { ok: false, reason: 'file could not be read' };
	}
	if (size === 0) return { ok: false, reason: 'file is empty' };
	if (size < SQLITE_MAGIC.length) return { ok: false, reason: 'file is too small to be a SQLite database' };

	let db: Database | null = null;
	try {
		db = new Database(path, { readonly: true });

		// Fails here rather than midway through the copy, when the live tables have
		// already been emptied.
		const integrity = db.prepare('PRAGMA integrity_check').all() as { integrity_check: string }[];
		const verdict = integrity[0]?.integrity_check ?? 'unknown';
		if (verdict !== 'ok') return { ok: false, reason: `integrity check failed: ${verdict}` };

		const hasMigrations = db
			.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
			.get();
		if (!hasMigrations) return { ok: false, reason: 'not a SpinWatch database (no schema_migrations table)' };

		const row = db.prepare('SELECT MAX(id) AS id FROM schema_migrations').get() as { id: number | null } | null;
		const migrationId = row?.id ?? 0;
		if (migrationId === 0) return { ok: false, reason: 'not a SpinWatch database (no applied migrations)' };

		const recorded = db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[];

		const known = maxKnownMigrationId();
		if (migrationId > known) {
			return {
				ok: false,
				reason: `backup is from a newer SpinWatch (schema ${migrationId}, this build supports ${known}). Upgrade before restoring`,
			};
		}
		const unknown = unknownMigrationIds(recorded);
		if (unknown.length > 0) {
			return {
				ok: false,
				reason: `backup records migration ${unknown.join(', ')}, which this build does not have. Restore it on the build that wrote it`,
			};
		}

		// The copy reads payload tables by name, so a view under a table's name would
		// run its query on the live server's thread, and a trigger would fire during
		// the payload's migration. SpinWatch's schema has neither (#490).
		const foreign = db
			.prepare(
				"SELECT type, name FROM sqlite_master WHERE type IN ('view', 'trigger') OR (type = 'table' AND sql LIKE 'CREATE VIRTUAL%') LIMIT 1",
			)
			.get() as { type: string; name: string } | null;
		if (foreign) {
			return { ok: false, reason: `not a SpinWatch database (unexpected ${foreign.type} "${foreign.name}")` };
		}

		const tables = (
			db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as {
				n: number;
			}
		).n;

		return { ok: true, migrationId, tables };
	} catch (err) {
		return { ok: false, reason: `not a readable SQLite database (${(err as Error).message})` };
	} finally {
		db?.close();
	}
}

export function looksLikeSqlite(head: Uint8Array): boolean {
	if (head.length < SQLITE_MAGIC.length) return false;
	return Buffer.from(head.subarray(0, SQLITE_MAGIC.length)).toString('binary') === SQLITE_MAGIC;
}

export type ResetResult = { tablesCleared: number };

// Returns the database to a fresh-install state.
//
// Drop-everything + re-migrate rather than DELETE-per-table, so the result is
// what a brand-new install produces — no leftover AUTOINCREMENT counters, and
// no table a future migration adds but a hand-maintained delete list forgot.
export function resetDatabase(db: Database): ResetResult {
	const tables = dataTables(db, RESET_PRESERVED);

	// PRAGMA foreign_keys is a no-op inside a transaction, so the drops run outside
	// one: dropping a parent before its children would trip the implicit row
	// deletion that DROP TABLE performs.
	db.exec('PRAGMA foreign_keys = OFF');
	try {
		for (const name of tables) db.exec(`DROP TABLE IF EXISTS "${name}"`);
		// Rebuilds from migration 1, which re-seeds the config defaults.
		db.exec('DELETE FROM schema_migrations');
		runMigrations(db);
	} finally {
		db.exec('PRAGMA foreign_keys = ON');
		forgetIdentityIds(db);
	}

	return { tablesCleared: tables.length };
}

export type ImportResult = { migrationId: number; tablesCopied: number; rowsCopied: number };

// Replaces the live database's contents with those of `srcPath`.
//
// The payload is migrated to this build's schema first, on its own connection,
// so the copy below is always same-shape → same-shape. That is what lets an
// older backup restore into a newer SpinWatch with no per-version import path.
export function importDatabase(db: Database, srcPath: string): ImportResult {
	const inspection = inspectBackupFile(srcPath);
	if (!inspection.ok) throw new InvalidBackupError(inspection.reason);

	// Mutates the uploaded temp file, never the live DB.
	const incoming = new Database(srcPath);
	try {
		incoming.exec('PRAGMA foreign_keys = ON');
		runMigrations(incoming);
	} finally {
		incoming.close();
	}

	db.exec(`ATTACH ${JSON.stringify(srcPath)} AS restore_src`);
	try {
		const tables = dataTables(db, IMPORT_PRESERVED);
		let rowsCopied = 0;

		db.transaction(() => {
			// Checked at COMMIT rather than per-statement, so tables can be emptied and
			// refilled in any order. A genuinely inconsistent payload still fails, at
			// COMMIT, rolling the whole thing back.
			db.exec('PRAGMA defer_foreign_keys = ON');

			for (const name of [...tables].reverse()) db.exec(`DELETE FROM main."${name}"`);

			for (const name of tables) {
				const target = columnsOf(db, 'main', name);
				const source = new Set(columnsOf(db, 'restore_src', name));
				if (source.size === 0) throw new InvalidBackupError(`backup is missing the "${name}" table`);

				const missing = target.filter(c => !source.has(c));
				if (missing.length) throw new InvalidBackupError(`backup's "${name}" table is missing: ${missing.join(', ')}`);

				// Explicit column lists, never `SELECT *`: two databases at the same migration
				// level can still order columns differently (an ALTER-added column lands last
				// on an upgraded DB, in declaration order on a fresh one), and a positional
				// copy would silently transpose values between same-typed columns.
				const cols = target.map(c => `"${c}"`).join(', ');
				db.exec(`INSERT INTO main."${name}" (${cols}) SELECT ${cols} FROM restore_src."${name}"`);
				rowsCopied += (db.prepare(`SELECT COUNT(*) AS n FROM main."${name}"`).get() as { n: number }).n;
			}
			// A backup taken during activity holds sessions only its own sampler could close.
			reconcileOpenIoSessions(db);
		})();

		return { migrationId: inspection.migrationId, tablesCopied: tables.length, rowsCopied };
	} finally {
		db.exec('DETACH restore_src');
		forgetIdentityIds(db);
	}
}
