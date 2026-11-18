import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { snapshotTo } from './maintenance';
import { migrations, type Migration } from './migrations';

// Own prefix, not `spinwatch-`: backupDatabase prunes that namespace to its own
// limit, and a boot-time snapshot must not evict a pre-import safety copy.
const PREFIX = 'pre-migrate-';
const KEEP_PRE_MIGRATE = 2;

// Thrown at boot when the database was written by a newer build (#192). Rolling
// back across a destructive migration otherwise surfaces as a SQLite error from
// deep inside some query, with nothing pointing at the cause.
export class NewerSchemaError extends Error {}

function appliedIds(db: Database): number[] | null {
	const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
	if (!has) return null;
	return (db.prepare('SELECT id FROM schema_migrations').all() as { id: number }[]).map(r => r.id);
}

function listBackups(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter(f => f.startsWith(PREFIX) && f.endsWith('.db'))
		.sort();
}

// A failed snapshot throws: we never migrate without one.
export function guardSchema(db: Database, defs: Migration[] = migrations): string | null {
	const file = db.filename;
	if (!file || file === ':memory:') return null;

	const applied = appliedIds(db);
	if (!applied || applied.length === 0) return null;

	const known = new Set(defs.map(m => m.id));
	const knownMax = Math.max(0, ...known);
	const appliedMax = Math.max(...applied);
	if (appliedMax > knownMax) {
		const dir = join(dirname(file), 'backups');
		const latest = listBackups(dir).at(-1);
		const restore = latest ? `Restore ${join(dir, latest)} (taken before the last upgrade), or run` : 'Run';
		throw new NewerSchemaError(
			`This database was written by a newer version of SpinWatch (schema ${appliedMax}, this build knows ${knownMax}). ` +
				`${restore} the newer image again. Refusing to start rather than read a schema this build does not understand.`,
		);
	}

	if (!defs.some(m => !applied.includes(m.id))) return null;

	const dir = join(dirname(file), 'backups');
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	// Zero-padded from-schema so the name sorts by compatibility, which is what
	// decides whether a copy is restorable by a given build; the stamp breaks ties.
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const path = join(dir, `${PREFIX}${String(appliedMax).padStart(4, '0')}-${stamp}.db`);
	snapshotTo(db, path);

	const mine = listBackups(dir);
	for (const old of mine.slice(0, Math.max(0, mine.length - KEEP_PRE_MIGRATE))) {
		try {
			unlinkSync(join(dir, old));
		} catch {
			// Pruning is housekeeping, never a reason to fail the boot.
		}
	}
	return path;
}
