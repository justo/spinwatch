import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { log } from '../log';
import { snapshotTo } from './maintenance';
import { migrations, type Migration } from './migrations';

// Own prefix, not `spinwatch-`: every build's backupDatabase prunes only that
// namespace, so only this file ever deletes one of these.
const PREFIX = 'pre-migrate-';
const KEEP_PRE_MIGRATE = 2;
// A complete snapshot not yet published: its migrations had not committed when it was named.
const STAGED = '.staged';

export class NewerSchemaError extends Error {}
export class PreMigrateBackupError extends Error {}

export type StagedBackup = {
	commit(): string | null;
	discard(): void;
};

function appliedRows(db: Database): { id: number; name: string }[] | null {
	const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
	if (!has) return null;
	return db.prepare('SELECT id, name FROM schema_migrations').all() as { id: number; name: string }[];
}

const schemaTag = (schema: number): string => String(schema).padStart(4, '0');

type Copy = { file: string; schema: number; stamp: string; staged: boolean };

function preMigrateCopies(dir: string): Copy[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.map(file => ({ file, m: /^pre-migrate-(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)\.db(\.staged)?$/.exec(file) }))
		.filter(({ m }) => m !== null)
		.map(({ file, m }) => ({ file, schema: Number(m![1]), stamp: m![2] ?? '', staged: m![3] !== undefined }))
		.sort((a, b) => a.stamp.localeCompare(b.stamp));
}

// The most recently taken copy this build can open: the least data lost on restore.
export function restorableCopy(dir: string, knownMax: number): string | null {
	const best = preMigrateCopies(dir)
		.filter(c => !c.staged && c.schema <= knownMax)
		.at(-1);
	return best ? join(dir, best.file) : null;
}

function refusal(file: string, appliedMax: number, knownMax: number, foreign: boolean): NewerSchemaError {
	const dir = join(dirname(file), 'backups');
	if (foreign) {
		return new NewerSchemaError(
			`SpinWatch cannot start: ${file} records migrations this version numbers differently, so it was ` +
				'written by a build from before the ' +
				'schema squash or by an unrelated build. Nothing has been changed or deleted. Restore a backup taken on ' +
				'the build that wrote it, or move the file aside to start from an empty database.',
		);
	}
	const copy = restorableCopy(dir, knownMax);
	const name = basename(file);
	const head =
		`SpinWatch cannot start: ${file} was last used by a newer version of SpinWatch ` +
		`(database schema ${appliedMax}; this version reads up to ${knownMax}). Nothing has been changed or deleted.`;
	const back =
		'Or, to keep your data as it is now, switch back to the newer version without restoring; it starts normally.';
	if (!copy) {
		return new NewerSchemaError(
			`${head} No backup this version can read was found in ${dir}: either the upgrade predates automatic ` +
				`backups, or its copy was pruned (only the ${KEEP_PRE_MIGRATE} most recent upgrades keep one). ${back}`,
		);
	}
	return new NewerSchemaError(
		`${head} To use this version, restore the copy SpinWatch saved before that upgrade: stop the app; move ` +
			`${file}, ${name}-wal and ${name}-shm aside (keep them: they are the only copy of the newer data); copy ` +
			`${copy} to ${file}; start the app again. Anything recorded since that upgrade is not in the copy, and the ` +
			`copy itself is kept. ${back}`,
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
	const others = preMigrateCopies(dir).filter(c => !c.staged && c.file !== keep);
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

	const rows = appliedRows(db);
	if (!rows || rows.length === 0) return null;
	const applied = new Set(rows.map(r => r.id));

	const knownMax = Math.max(0, ...defs.map(m => m.id));
	const appliedMax = Math.max(...applied);
	const names = new Map(defs.map(m => [m.id, m.name]));
	const foreign = rows.some(r => names.has(r.id) && names.get(r.id) !== r.name);
	if (foreign || appliedMax > knownMax) throw refusal(file, appliedMax, knownMax, foreign);

	const dir = join(dirname(file), 'backups');
	settleLeftovers(dir, appliedMax);
	if (!defs.some(m => !applied.has(m.id))) return null;

	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);

	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const path = join(dir, `${PREFIX}${schemaTag(appliedMax)}-${stamp}.db`);
	const pending = `${path}.${randomUUID()}.tmp`;
	const staged = `${path}${STAGED}`;
	try {
		snapshotTo(db, pending);
		renameSync(pending, staged);
	} catch (e) {
		removeQuietly(pending);
		throw new PreMigrateBackupError(
			`SpinWatch cannot start: saving a backup of ${file} to ${dir} before upgrading it failed, so nothing was ` +
				`upgraded. Check that the data volume has free space and is writable, then start the app again. (${e})`,
		);
	}
	return {
		commit: () => publish(dir, staged, appliedMax),
		discard: () => removeQuietly(staged),
	};
}

// Never throws: the database is already migrated, and the next boot retries a staged copy.
function publish(dir: string, staged: string, schema: number): string | null {
	const path = staged.slice(0, -STAGED.length);
	try {
		renameSync(staged, path);
	} catch (e) {
		log.warn('pre-migrate backup not published; the next boot retries', { path: staged, err: String(e) });
		return null;
	}
	try {
		prune(dir, basename(path), schema);
	} catch (e) {
		log.warn('pre-migrate backup pruning failed', { dir, err: String(e) });
	}
	return path;
}

// What a killed boot left. A .tmp is incomplete. A staged copy below the current schema
// was taken before migrations that committed, so it is published; one at the current
// schema belongs to an upgrade that rolled back. The refusal never names a staged copy,
// so a restore can never be from one.
function settleLeftovers(dir: string, appliedMax: number): void {
	if (!existsSync(dir)) return;
	for (const f of readdirSync(dir)) if (f.startsWith(PREFIX) && f.endsWith('.tmp')) removeQuietly(join(dir, f));
	for (const c of preMigrateCopies(dir).filter(c => c.staged)) {
		if (c.schema < appliedMax) publish(dir, join(dir, c.file), c.schema);
		else removeQuietly(join(dir, c.file));
	}
}
