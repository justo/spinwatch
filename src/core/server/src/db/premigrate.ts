import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { log } from '../log';
import { snapshotTo } from './maintenance';
import { migrations, type Migration, unknownMigrationIds } from './migrations';

// Own prefix, not `spinwatch-`: every build's backupDatabase prunes only that
// namespace, so only this file ever deletes one of these.
const PREFIX = 'pre-migrate-';
const KEEP_PRE_MIGRATE = 2;

export class NewerSchemaError extends Error {}
export class PreMigrateBackupError extends Error {}

export type MigrationBackup = {
	commit(): string | null;
	discard(): void;
};

function appliedRows(db: Database): { id: number }[] | null {
	const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
	if (!has) return null;
	return db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[];
}

const schemaTag = (schema: number): string => String(schema).padStart(4, '0');

type Copy = { file: string; schema: number; stamp: string };

function preMigrateCopies(dir: string): Copy[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.map(file => ({ file, m: /^pre-migrate-(\d+)-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)\.db$/.exec(file) }))
		.filter(({ m }) => m !== null)
		.map(({ file, m }) => ({ file, schema: Number(m![1]), stamp: m![2] ?? '' }))
		.sort((a, b) => a.stamp.localeCompare(b.stamp));
}

// The most recently taken copy at a schema this build reads: the least data lost on restore.
export function restorableCopy(dir: string, knownMax: number): string | null {
	try {
		const best = preMigrateCopies(dir)
			.filter(c => c.schema <= knownMax)
			.at(-1);
		return best ? join(dir, best.file) : null;
	} catch {
		return null;
	}
}

function refusal(file: string, unknown: number[], knownMax: number): NewerSchemaError {
	const dir = join(dirname(file), 'backups');
	const copy = restorableCopy(dir, knownMax);
	const steps = (from: string) =>
		`stop the app; move ${file}, and ${file}-wal and ${file}-shm if present, aside (keep them: they are the only copy of ` +
		`the data as it is now); copy ${from} to ${file}; start the app again.`;
	const head =
		`SpinWatch cannot start: ${file} was last used by a newer version of SpinWatch ` +
		`(it records migration ${unknown.join(', ')}; this version reads up to ${knownMax}). Its data has not been changed.`;
	const back =
		'Or, to keep your data as it is now, switch back to the newer version without restoring; it starts normally.';
	if (!copy) {
		return new NewerSchemaError(
			`${head} No backup this version can read was found in ${dir}: either the upgrade predates automatic ` +
				`backups, or its copy was pruned by a later upgrade. ${back}`,
		);
	}
	return new NewerSchemaError(
		`${head} To use this version, restore the most recent backup it can read: ${steps(copy)} ` +
			`Anything recorded after that backup was taken is not in it, and the backup itself is kept. ${back}`,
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

// Refuses a newer schema, and takes a snapshot when migrations are pending.
// Older copies are pruned only by commit(); discard() removes just the new one.
export function prepareMigration(db: Database, defs: Migration[] = migrations): MigrationBackup | null {
	const file = db.filename;
	if (!file || file === ':memory:') return null;

	const rows = appliedRows(db);
	if (!rows || rows.length === 0) return null;
	const applied = new Set(rows.map(r => r.id));

	const appliedMax = Math.max(...applied);
	const unknown = unknownMigrationIds(rows, defs);
	if (unknown.length > 0) throw refusal(file, unknown, Math.max(0, ...defs.map(m => m.id)));
	if (!defs.some(m => !applied.has(m.id))) return null;

	const dir = join(dirname(file), 'backups');
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const path = join(dir, `${PREFIX}${schemaTag(appliedMax)}-${stamp}.db`);
	// Ends in .db so the repo's *.db ignore rule covers one left in a dev tree.
	const pending = `${path.slice(0, -3)}.${randomUUID()}.tmp.db`;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		// Left by a boot killed mid-snapshot; never complete, so never restorable.
		for (const f of readdirSync(dir)) if (f.startsWith(PREFIX) && f.endsWith('.tmp.db')) removeQuietly(join(dir, f));
		log.info('saving a pre-migrate backup before upgrading the database', { path });
		snapshotTo(db, pending);
		renameSync(pending, path);
		log.info('pre-migrate backup saved', { path });
	} catch (e) {
		removeQuietly(pending);
		throw new PreMigrateBackupError(
			`SpinWatch cannot start: saving a backup of ${file} to ${dir} before upgrading it failed, so nothing was ` +
				`upgraded. Check that the data volume has free space and is writable, then start the app again. (${e})`,
		);
	}
	return {
		commit() {
			try {
				prune(dir, basename(path), appliedMax);
			} catch (e) {
				log.warn('pre-migrate backup pruning failed', { dir, err: String(e) });
			}
			return path;
		},
		discard: () => removeQuietly(path),
	};
}
