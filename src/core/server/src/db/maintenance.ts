// Whole-database maintenance: snapshot (export), restore (import), and reset.
//
// These are the only operations in the codebase that destroy user data
// wholesale, so the rules here are deliberately stricter than anywhere else:
//
//   • Every destructive call takes a safety copy first (backupDatabase), kept
//     alongside the live DB. A bad import is recoverable by hand.
//   • `auth_state` is NEVER read from an imported file and never cleared by a
//     reset. It holds the HMAC secret that signs session cookies: importing it
//     would let a crafted backup plant a secret its author already knows, and
//     forge sessions forever after. Preserving it also keeps the operator who
//     is performing the restore logged in, so they can verify the result.
//   • A restore runs entirely through the *live* Database handle (ATTACH + copy
//     inside one transaction) rather than swapping the file underneath it. The
//     poll loop, the SSE stream and every route hold that handle; replacing the
//     file would leave them all pointed at a deleted inode until a restart.
//
// bun:sqlite is synchronous and the server is single-threaded, so a whole
// import or reset runs to completion without the poll loop interleaving. That
// is what makes rebuild-in-place safe without a lock file.

import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { migrations, runMigrations } from './migrations';

// Tables that survive both a reset and an import. `auth_state` for the reasons
// above; `schema_migrations` because the schema itself is rebuilt/migrated by
// this module, not copied from the payload.
const PRESERVED_TABLES = new Set(['auth_state', 'schema_migrations']);

// Every SQLite file begins with this exact 16-byte string. Cheapest possible
// rejection of "user picked the wrong file", before we hand anything to SQLite.
const SQLITE_MAGIC = 'SQLite format 3\0';

// How many automatic safety copies to keep before pruning the oldest.
const KEEP_BACKUPS = 5;

export type BackupInfo = { path: string; bytes: number };

// The highest migration id this build knows how to apply. A payload recording a
// migration beyond this was written by a NEWER SpinWatch: its schema may have
// columns and tables this code cannot read, so importing it would silently
// discard them. Refuse instead (same stance as #192).
export function maxKnownMigrationId(): number {
	return migrations.reduce((max, m) => Math.max(max, m.id), 0);
}

// Resolves the directory holding the live database file. Returns null for
// in-memory databases (tests), which have no directory and need no backups.
function databaseDir(db: Database): string | null {
	const file = db.filename;
	if (!file || file === ':memory:') return null;
	return dirname(file);
}

// Lists the tables a restore/reset operates on, in sqlite_master order.
// Excludes SQLite's own bookkeeping tables and the preserved set.
function dataTables(db: Database, schema: 'main' | 'src' = 'main'): string[] {
	const rows = db
		.prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
		.all() as { name: string }[];
	return rows.map(r => r.name).filter(n => !PRESERVED_TABLES.has(n));
}

function columnsOf(db: Database, schema: string, table: string): string[] {
	const rows = db.prepare(`PRAGMA ${schema}.table_info("${table}")`).all() as { name: string }[];
	return rows.map(r => r.name);
}

// Writes a consistent snapshot of `db` to `destPath`.
//
// VACUUM INTO rather than copying the file: it takes a read transaction for the
// duration, so the output is a single coherent point-in-time image even while
// the poll loop is writing. Copying `spinwatch.db` off disk would race the WAL
// and can produce a torn file that only fails much later, on restore.
export function snapshotTo(db: Database, destPath: string): number {
	if (existsSync(destPath)) unlinkSync(destPath);
	db.exec(`VACUUM INTO ${JSON.stringify(destPath)}`);
	return statSync(destPath).size;
}

// Takes an automatic safety copy before a destructive operation, into a
// `backups/` directory next to the live DB, and prunes to the newest
// KEEP_BACKUPS. Returns null for in-memory databases.
//
// Failure here is deliberately fatal to the caller: if we cannot take a backup,
// we do not proceed with the thing the backup exists to undo.
export function backupDatabase(db: Database, reason: string): BackupInfo | null {
	const dir = databaseDir(db);
	if (!dir) return null;

	const backupDir = join(dir, 'backups');
	mkdirSync(backupDir, { recursive: true });

	// Timestamp BEFORE reason, so a lexicographic sort is a chronological one.
	// With the reason first, every `pre-import` sorted ahead of every
	// `pre-reset` regardless of age, and the prune below would delete the copy
	// it had just written while keeping five stale ones.
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const path = join(backupDir, `spinwatch-${stamp}-${reason}.db`);
	const bytes = snapshotTo(db, path);

	// Prune oldest-first, but only our own auto-backups — an operator's manually
	// parked file in the same directory is left alone.
	const mine = readdirSync(backupDir)
		.filter(f => f.startsWith('spinwatch-') && f.endsWith('.db'))
		.map(f => join(backupDir, f))
		.sort();
	for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_BACKUPS))) {
		try {
			unlinkSync(old);
		} catch {
			// A backup we cannot prune is not a reason to fail the operation.
		}
	}

	return { path, bytes };
}

export type InspectResult = { ok: true; migrationId: number; tables: number } | { ok: false; reason: string };

// Validates an uploaded file before it is allowed anywhere near the live DB.
// Ordered cheapest-check-first, and every failure is a caller error (400), not
// a server error — an operator picking the wrong file is expected, not a bug.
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

		// integrity_check reads every page and verifies the b-tree structure. A
		// truncated or bit-rotted upload fails here rather than midway through the
		// copy, when the live tables have already been emptied.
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

		const known = maxKnownMigrationId();
		if (migrationId > known) {
			return {
				ok: false,
				reason: `backup is from a newer SpinWatch (schema ${migrationId}, this build supports ${known}) — upgrade before restoring`,
			};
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

// Reads the first bytes of a buffer and reports whether it looks like SQLite.
export function looksLikeSqlite(head: Uint8Array): boolean {
	if (head.length < SQLITE_MAGIC.length) return false;
	return Buffer.from(head.subarray(0, SQLITE_MAGIC.length)).toString('binary') === SQLITE_MAGIC;
}

export type ResetResult = { tablesCleared: number };

// Returns the database to a fresh-install state: schema rebuilt from migration
// 1, config seeded with its defaults, no drives / history / alerts / API keys.
//
// Implemented as drop-everything + re-migrate rather than DELETE-per-table so
// the result is byte-for-byte what a brand-new install produces — no leftover
// AUTOINCREMENT counters, no table that a future migration adds but a
// hand-maintained delete list forgot.
export function resetDatabase(db: Database): ResetResult {
	// PRESERVED_TABLES is what carries the session-signing secret across the
	// rebuild: `auth_state` is simply never dropped, so its rows are untouched
	// and the migration that creates it is a CREATE TABLE IF NOT EXISTS no-op.
	const tables = dataTables(db);

	// foreign_keys is a no-op inside a transaction, so the drop phase runs
	// outside one. Dropping a parent before its children would otherwise trip
	// the implicit row deletion that DROP TABLE performs.
	db.exec('PRAGMA foreign_keys = OFF');
	try {
		for (const name of tables) db.exec(`DROP TABLE IF EXISTS "${name}"`);
		// Clearing the ledger makes runMigrations rebuild from migration 1, which
		// is what re-seeds the config defaults from schema.sql.
		db.exec('DELETE FROM schema_migrations');
		runMigrations(db);
	} finally {
		db.exec('PRAGMA foreign_keys = ON');
	}

	return { tablesCleared: tables.length };
}

export type ImportResult = { migrationId: number; tablesCopied: number; rowsCopied: number };

// Replaces the live database's contents with those of `srcPath`.
//
// The payload is migrated to this build's schema FIRST, in its own connection,
// so the copy below is always same-shape → same-shape. That is what lets an
// older backup restore into a newer SpinWatch without a per-version import path.
export function importDatabase(db: Database, srcPath: string): ImportResult {
	const inspection = inspectBackupFile(srcPath);
	if (!inspection.ok) throw new Error(inspection.reason);

	// Bring the payload up to our schema version on its own handle. This mutates
	// the uploaded temp file, never the live DB.
	const incoming = new Database(srcPath);
	try {
		incoming.exec('PRAGMA foreign_keys = ON');
		runMigrations(incoming);
	} finally {
		incoming.close();
	}

	db.exec(`ATTACH ${JSON.stringify(srcPath)} AS restore_src`);
	try {
		const tables = dataTables(db);
		let rowsCopied = 0;

		db.transaction(() => {
			// FK constraints are checked at COMMIT rather than per-statement, so the
			// tables can be emptied and refilled in any order without a transient
			// violation aborting the restore. A genuinely inconsistent payload still
			// fails — at COMMIT, rolling the whole thing back.
			db.exec('PRAGMA defer_foreign_keys = ON');

			for (const name of [...tables].reverse()) db.exec(`DELETE FROM main."${name}"`);

			for (const name of tables) {
				const target = columnsOf(db, 'main', name);
				const source = new Set(columnsOf(db, 'restore_src', name));
				if (source.size === 0) throw new Error(`backup is missing the "${name}" table`);

				const missing = target.filter(c => !source.has(c));
				if (missing.length) throw new Error(`backup's "${name}" table is missing: ${missing.join(', ')}`);

				// Explicit column lists on both sides — never `SELECT *`. Two databases
				// at the same migration level can still order columns differently
				// (an ALTER-added column lands last on an upgraded DB, but in
				// declaration order on a freshly created one), and a positional copy
				// would silently transpose values between same-typed columns.
				const cols = target.map(c => `"${c}"`).join(', ');
				db.exec(`INSERT INTO main."${name}" (${cols}) SELECT ${cols} FROM restore_src."${name}"`);
				rowsCopied += (db.prepare(`SELECT COUNT(*) AS n FROM main."${name}"`).get() as { n: number }).n;
			}
		})();

		return { migrationId: inspection.migrationId, tablesCopied: tables.length, rowsCopied };
	} finally {
		db.exec('DETACH restore_src');
	}
}
