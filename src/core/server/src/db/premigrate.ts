import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { snapshotTo } from './maintenance';
import { migrations, type Migration } from './migrations';

// Own prefix, not `spinwatch-`: every build's backupDatabase prunes only that
// namespace, so no version, older or newer, can delete one of these by count.
const PREFIX = 'pre-migrate-';

export class NewerSchemaError extends Error {}

function appliedIds(db: Database): number[] | null {
	const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
	if (!has) return null;
	return (db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[]).map(r => r.id);
}

const schemaTag = (schema: number): string => String(schema).padStart(4, '0');

function preMigrateCopies(dir: string): { file: string; schema: number }[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.map(file => ({ file, m: /^pre-migrate-(\d+)-.*\.db$/.exec(file) }))
		.filter(({ m }) => m !== null)
		.map(({ file, m }) => ({ file, schema: Number(m![1]) }))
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
	snapshotTo(db, path);

	// Only an older copy at the same schema is replaced: the new one is the same
	// restore point with more history. Copies at other schemas are never deleted.
	for (const c of preMigrateCopies(dir)) {
		if (c.schema !== appliedMax || join(dir, c.file) === path) continue;
		try {
			unlinkSync(join(dir, c.file));
		} catch {
			// Housekeeping, never a reason to fail the boot.
		}
	}
	return path;
}
