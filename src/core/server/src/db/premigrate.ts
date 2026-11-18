import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { snapshotTo } from './maintenance';
import { migrations, type Migration } from './migrations';

// Own prefix, not `spinwatch-`: every build's backupDatabase prunes only that
// namespace, so only this file ever deletes one of these.
const PREFIX = 'pre-migrate-';
const KEEP_PRE_MIGRATE = 2;

export class NewerSchemaError extends Error {}

function appliedIds(db: Database): number[] | null {
	const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
	if (!has) return null;
	return (db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[]).map(r => r.id);
}

const schemaTag = (schema: number): string => String(schema).padStart(4, '0');

function preMigrateCopies(dir: string): { file: string; schema: number; stamp: string }[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.map(file => ({ file, m: /^pre-migrate-(\d+)-(.*)\.db$/.exec(file) }))
		.filter(({ m }) => m !== null)
		.map(({ file, m }) => ({ file, schema: Number(m![1]), stamp: m![2] }))
		.sort((a, b) => a.file.localeCompare(b.file));
}

// The newest copy this build can open: the highest schema it knows, then the latest stamp.
export function restorableCopy(dir: string, knownMax: number): string | null {
	const usable = preMigrateCopies(dir).filter(c => c.schema <= knownMax);
	const best = usable.at(-1);
	return best ? join(dir, best.file) : null;
}

function refusal(file: string, appliedMax: number, knownMax: number): NewerSchemaError {
	const dir = join(dirname(file), 'backups');
	const copy = restorableCopy(dir, knownMax);
	const name = basename(file);
	const head =
		`SpinWatch cannot start: ${file} was last used by a newer version of SpinWatch ` +
		`(database schema ${appliedMax}; this version reads up to ${knownMax}). Nothing has been changed or deleted.`;
	const back = 'To keep your data as it is now, switch back to the newer version; it starts normally.';
	if (!copy) {
		return new NewerSchemaError(
			`${head} No backup this version can read was found in ${dir}: the upgrade predates automatic backups. ${back}`,
		);
	}
	return new NewerSchemaError(
		`${head} To use this version, restore the copy SpinWatch saved before that upgrade: stop the app, ` +
			`copy ${copy} over ${file}, delete ${name}-wal and ${name}-shm beside it if present, and start the app again. ` +
			`Anything recorded since that upgrade is lost; the backup itself is kept. ${back}`,
	);
}

// A failed snapshot throws: we never migrate without one.
export function guardSchema(db: Database, defs: Migration[] = migrations): string | null {
	const file = db.filename;
	if (!file || file === ':memory:') return null;

	const applied = appliedIds(db);
	if (!applied || applied.length === 0) return null;

	const knownMax = Math.max(0, ...defs.map(m => m.id));
	const appliedMax = Math.max(...applied);
	if (appliedMax > knownMax) throw refusal(file, appliedMax, knownMax);

	if (!defs.some(m => !applied.includes(m.id))) return null;

	const dir = join(dirname(file), 'backups');
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const path = join(dir, `${PREFIX}${schemaTag(appliedMax)}-${stamp}.db`);
	// Only completed snapshots get a .db name. A crash or failed VACUUM must
	// never leave a partial file that restorableCopy can recommend restoring.
	const pending = `${path}.${randomUUID()}.tmp`;
	try {
		snapshotTo(db, pending);
		renameSync(pending, path);
	} catch (e) {
		try {
			unlinkSync(pending);
		} catch {
			// Preserve the snapshot error; an orphaned .tmp is never restorable.
		}
		throw e;
	}

	// Pruned by when each copy was taken, never by schema, so the copy just taken
	// (the way back to the version being upgraded from) is always kept.
	const isNew = (c: { file: string }) => join(dir, c.file) === path;
	const copies = preMigrateCopies(dir);
	const same = copies.filter(c => c.schema === appliedMax && !isNew(c));
	const rest = copies.filter(c => !same.includes(c)).sort((a, b) => a.stamp.localeCompare(b.stamp));
	const doomed = [...same, ...rest.slice(0, Math.max(0, rest.length - KEEP_PRE_MIGRATE))];
	for (const c of doomed) {
		if (isNew(c)) continue;
		try {
			unlinkSync(join(dir, c.file));
		} catch {
			// Housekeeping, never a reason to fail the boot.
		}
	}
	return path;
}
