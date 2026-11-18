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
export class PreMigrateBackupError extends Error {}

export type StagedBackup = {
	path: string;
	commit(): string;
	discard(): void;
};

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
		.map(({ file, m }) => ({ file, schema: Number(m![1]), stamp: m![2] ?? '' }))
		.sort((a, b) => a.stamp.localeCompare(b.stamp));
}

// The most recently taken copy this build can open: the least data lost on restore.
export function restorableCopy(dir: string, knownMax: number): string | null {
	const best = preMigrateCopies(dir)
		.filter(c => c.schema <= knownMax)
		.at(-1);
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
			`${head} No backup this version can read was found in ${dir}: either the upgrade predates automatic ` +
				`backups, or its copy was pruned (only the ${KEEP_PRE_MIGRATE} most recent upgrades keep one). ${back}`,
		);
	}
	return new NewerSchemaError(
		`${head} To use this version, restore the copy SpinWatch saved before that upgrade: stop the app, ` +
			`copy ${copy} over ${file}, delete ${name}-wal and ${name}-shm beside it if present, and start the app again. ` +
			`Anything recorded since that upgrade is lost; the backup itself is kept. ${back}`,
	);
}

function removeQuietly(path: string): void {
	try {
		unlinkSync(path);
	} catch {
		// Housekeeping, never a reason to fail the boot.
	}
}

function prune(dir: string, keep: string, schema: number): void {
	const others = preMigrateCopies(dir).filter(c => c.file !== keep);
	const same = others.filter(c => c.schema === schema);
	const rest = others.filter(c => c.schema !== schema);
	const doomed = [...same, ...rest.slice(0, Math.max(0, rest.length - (KEEP_PRE_MIGRATE - 1)))];
	for (const c of doomed) removeQuietly(join(dir, c.file));
}

// Refuses a newer schema, and stages a snapshot when migrations are pending. Nothing
// in backups/ changes until commit(), so a failed migration leaves them as they were.
export function prepareMigration(db: Database, defs: Migration[] = migrations): StagedBackup | null {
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
	// Left by a boot killed mid-snapshot; core is the only writer here.
	for (const f of readdirSync(dir)) if (f.startsWith(PREFIX) && f.endsWith('.tmp')) removeQuietly(join(dir, f));

	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const path = join(dir, `${PREFIX}${schemaTag(appliedMax)}-${stamp}.db`);
	const pending = `${path}.${randomUUID()}.tmp`;
	try {
		snapshotTo(db, pending);
	} catch (e) {
		removeQuietly(pending);
		throw new PreMigrateBackupError(
			`SpinWatch cannot start: saving a backup of ${file} to ${dir} before upgrading it failed, so nothing was ` +
				`upgraded. Check that the data volume has free space and is writable, then start the app again. (${e})`,
		);
	}
	return {
		path,
		commit() {
			renameSync(pending, path);
			prune(dir, basename(path), appliedMax);
			return path;
		},
		discard() {
			removeQuietly(pending);
		},
	};
}
