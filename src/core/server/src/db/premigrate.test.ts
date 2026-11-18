import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { openDb } from './index';
import { migrations, runMigrations, type Migration } from './migrations';
import { NewerSchemaError, PreMigrateBackupError, prepareMigration, restorableCopy } from './premigrate';

const dirs: string[] = [];
function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), 'premigrate-'));
	dirs.push(d);
	return d;
}
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const noop = (id: number): Migration => ({ id, name: `m${id}`, up: () => {} });
const copyAt = (path: string, ids: number[], name = (id: number) => `m${id}`): void => {
	const c = new Database(path, { create: true });
	runMigrations(
		c,
		ids.map(id => ({ ...noop(id), name: name(id) })),
	);
	c.close();
};
const backups = (dir: string): string[] =>
	existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')).filter(f => f.startsWith('pre-migrate-')) : [];

const guardSchema = (db: Database, defs: Migration[]): string | null => prepareMigration(db, defs)?.commit() ?? null;
const upgrade = (db: Database, defs: Migration[]): void => {
	guardSchema(db, defs);
	runMigrations(db, defs);
};

describe('prepareMigration', () => {
	test('takes no backup on a fresh database', () => {
		const dir = tmp();
		openDb(join(dir, 'a.db')).close();
		expect(backups(dir)).toEqual([]);
	});

	test('takes no backup when already up to date', () => {
		const dir = tmp();
		openDb(join(dir, 'a.db')).close();
		openDb(join(dir, 'a.db')).close();
		expect(backups(dir)).toEqual([]);
	});

	test('backs up an existing database before pending migrations, named by from-schema', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1), noop(2)]);
		db.exec('CREATE TABLE marker (v INTEGER)');
		db.exec('INSERT INTO marker VALUES (7)');
		const path = guardSchema(db, [noop(1), noop(2), noop(3)]);
		expect(path).not.toBeNull();
		expect(backups(dir)).toHaveLength(1);
		expect(backups(dir)[0]).toMatch(/^pre-migrate-0002-/);
		const copy = new Database(path!, { readonly: true });
		expect((copy.prepare('SELECT v FROM marker').get() as { v: number }).v).toBe(7);
		expect((copy.prepare('SELECT MAX(id) AS m FROM schema_migrations').get() as { m: number }).m).toBe(2);
		copy.close();
		expect(readdirSync(join(dir, 'backups'))).toEqual(backups(dir));
		db.close();
	});

	test('a failed snapshot leaves the previous restore point intact and no partial copy', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		try {
			runMigrations(db, [noop(1)]);
			const previous = guardSchema(db, [noop(1), noop(2)])!;
			runMigrations(db, [noop(1), noop(2)]);
			// VACUUM fails after snapshotTo creates its destination file.
			db.exec('BEGIN');
			try {
				expect(() => prepareMigration(db, [noop(1), noop(2), noop(3)])).toThrow(PreMigrateBackupError);
			} finally {
				db.exec('ROLLBACK');
			}
			expect(restorableCopy(join(dir, 'backups'), [noop(1), noop(2)])).toBe(previous);
			expect(readdirSync(join(dir, 'backups'))).toEqual([basename(previous)]);
			const copy = new Database(previous, { readonly: true });
			try {
				expect((copy.query('SELECT MAX(id) AS id FROM schema_migrations').get() as { id: number }).id).toBe(1);
			} finally {
				copy.close();
			}
		} finally {
			db.close();
		}
	});

	test('an interrupted snapshot is never offered as a restore point', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		mkdirSync(b);
		writeFileSync(join(b, 'pre-migrate-0002-2026-01-01T00-00-00-000Z.interrupted.tmp.db'), '');
		expect(restorableCopy(b, [noop(1), noop(2)])).toBeNull();
	});

	test('keeps the copy just taken and the most recently taken other one', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		mkdirSync(b);
		const old = [
			'pre-migrate-0001-2018-01-01T00-00-00-000Z.db',
			'pre-migrate-0009-2019-01-01T00-00-00-000Z.db',
			'pre-migrate-0008-2020-01-01T00-00-00-000Z.db',
			'pre-migrate-0007-2021-01-01T00-00-00-000Z.db',
		];
		for (const f of old) writeFileSync(join(b, f), '');
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1)]);
		const path = guardSchema(db, [noop(1), noop(2)])!;
		expect(backups(dir).sort()).toEqual(
			['pre-migrate-0007-2021-01-01T00-00-00-000Z.db', path.slice(b.length + 1)].sort(),
		);
		db.close();
	});

	test('leaves the import and reset safety copies alone', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1)]);
		mkdirSync(join(dir, 'backups'));
		writeFileSync(join(dir, 'backups', 'spinwatch-x.db'), '');
		guardSchema(db, [noop(1), noop(2)]);
		expect(existsSync(join(dir, 'backups', 'spinwatch-x.db'))).toBe(true);
		db.close();
	});

	test('the refusal names the newest copy this build can read, with restore steps', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1), noop(2)]);
		guardSchema(db, [noop(1), noop(2), noop(3)]);
		runMigrations(db, [noop(1), noop(2), noop(3)]);
		guardSchema(db, [noop(1), noop(2), noop(3), noop(4)]);
		runMigrations(db, [noop(1), noop(2), noop(3), noop(4)]);
		const before = backups(dir).sort();
		let err: unknown;
		try {
			guardSchema(db, [noop(1), noop(2)]);
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(NewerSchemaError);
		const msg = (err as Error).message;
		const want = before.find(f => f.startsWith('pre-migrate-0002-'))!;
		expect(msg).toContain(join(dir, 'backups', want));
		expect(msg).toContain(join(dir, 'a.db-wal'));
		expect(msg).toContain('switch back to the newer version');
		expect(backups(dir).sort()).toEqual(before);
		db.close();
	});

	test('restorableCopy skips copies newer than this build', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		mkdirSync(b);
		copyAt(join(b, 'pre-migrate-0002-2026-01-01T00-00-00-000Z.db'), [1, 2]);
		copyAt(join(b, 'pre-migrate-0003-2026-02-01T00-00-00-000Z.db'), [1, 2, 3]);
		copyAt(join(b, 'pre-migrate-0005-2026-03-01T00-00-00-000Z.db'), [1, 2, 3, 4, 5]);
		const four = [noop(1), noop(2), noop(3), noop(4)];
		expect(restorableCopy(b, four)).toBe(join(b, 'pre-migrate-0003-2026-02-01T00-00-00-000Z.db'));
		expect(restorableCopy(b, [noop(1)])).toBeNull();
	});

	test('restorableCopy skips a copy recording a foreign migration or an unreadable file', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		mkdirSync(b);
		copyAt(join(b, 'pre-migrate-0001-2026-01-01T00-00-00-000Z.db'), [1]);
		copyAt(join(b, 'pre-migrate-0002-2026-02-01T00-00-00-000Z.db'), [1, 2], id => (id === 2 ? 'dev' : `m${id}`));
		writeFileSync(join(b, 'pre-migrate-0002-2026-03-01T00-00-00-000Z.db'), 'not sqlite');
		expect(restorableCopy(b, [noop(1), noop(2)])).toBe(join(b, 'pre-migrate-0001-2026-01-01T00-00-00-000Z.db'));
	});

	test('restorableCopy prefers the most recently taken copy over a higher schema', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		mkdirSync(b);
		const jan = 'pre-migrate-0003-2026-01-01T00-00-00-000Z.db';
		const jun = 'pre-migrate-0002-2026-06-01T00-00-00-000Z.db';
		copyAt(join(b, jan), [1, 2, 3]);
		copyAt(join(b, jun), [1, 2]);
		expect(restorableCopy(b, [noop(1), noop(2), noop(3)])).toBe(join(b, jun));
	});

	test('refuses a database from a newer schema and names the way out', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1), noop(2), noop(3)]);
		let err: unknown;
		try {
			guardSchema(db, [noop(1), noop(2)]);
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(NewerSchemaError);
		expect((err as Error).message).toContain('it records migration 3; this version reads up to 2');
		expect((err as Error).message).toContain('No backup this version can read');
		expect((err as Error).message).toContain('or its copy was pruned');
		expect(backups(dir)).toEqual([]);
		db.close();
	});

	test('openDb refuses a newer schema', () => {
		const dir = tmp();
		const path = join(dir, 'a.db');
		const db = openDb(path);
		const next = Math.max(...migrations.map(m => m.id)) + 1;
		db.prepare('INSERT INTO schema_migrations (id, name) VALUES (?, ?)').run(next, 'from the future');
		db.close();
		expect(() => openDb(path)).toThrow(NewerSchemaError);
	});

	test('a failed migration changes nothing in backups/ and leaves the schema as it was', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		const db = new Database(join(dir, 'a.db'), { create: true });
		upgrade(db, [noop(1)]);
		upgrade(db, [noop(1), noop(2)]);
		upgrade(db, [noop(1), noop(2), noop(3)]);
		const before = readdirSync(b).sort();
		const boom: Migration = {
			id: 5,
			name: 'boom',
			up: () => {
				throw new Error('boom');
			},
		};
		const defs = [noop(1), noop(2), noop(3), noop(4), boom];
		for (let boot = 0; boot < 3; boot++) {
			const backup = prepareMigration(db, defs)!;
			expect(() => runMigrations(db, defs)).toThrow('boom');
			backup.discard();
			expect(readdirSync(b).sort()).toEqual(before);
			expect((db.prepare('SELECT MAX(id) AS m FROM schema_migrations').get() as { m: number }).m).toBe(3);
		}
		db.close();
	});

	test('a snapshot left by a killed boot is removed on the next one', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		mkdirSync(b);
		const orphan = join(b, 'pre-migrate-0001-2026-01-01T00-00-00-000Z.abc.tmp.db');
		writeFileSync(orphan, 'partial');
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1)]);
		guardSchema(db, [noop(1), noop(2)]);
		expect(existsSync(orphan)).toBe(false);
		db.close();
	});

	test('openDb leaves backups/ alone when a migration throws', () => {
		const dir = tmp();
		const path = join(dir, 'a.db');
		openDb(path).close();
		const db = new Database(path);
		db.exec('DELETE FROM schema_migrations WHERE id = (SELECT MAX(id) FROM schema_migrations)');
		db.exec('CREATE TABLE IF NOT EXISTS x (v INTEGER)');
		db.close();
		const last = migrations.at(-1)!;
		const up = last.up;
		last.up = () => {
			throw new Error('boom');
		};
		try {
			expect(() => openDb(path)).toThrow('boom');
		} finally {
			last.up = up;
		}
		expect(existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')) : []).toEqual([]);
	});

	test('a database whose migration names differ is not called newer', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1), { id: 2, name: 'pre-squash', up: () => {} }, noop(3)]);
		let err: unknown;
		try {
			prepareMigration(db, [noop(1), noop(2)]);
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(NewerSchemaError);
		expect((err as Error).message).toContain('before the schema squash');
		expect((err as Error).message).not.toContain('switch back to the newer version');
		db.close();
	});

	test('a file an operator parks under the prefix is neither restored nor pruned', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		mkdirSync(b);
		const parked = join(b, 'pre-migrate-0001-keep.db');
		writeFileSync(parked, '');
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1)]);
		const taken = guardSchema(db, [noop(1), noop(2)]);
		expect(existsSync(parked)).toBe(true);
		expect(restorableCopy(b, [noop(1)])).toBe(taken);
		db.close();
	});

	test('refuses a database from another lineage even when its schema is not newer', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1), { id: 2, name: 'pre-squash', up: () => {} }]);
		expect(() => prepareMigration(db, [noop(1), noop(2), noop(3)])).toThrow('before the schema squash');
		expect(existsSync(join(dir, 'backups'))).toBe(false);
		db.close();
	});

	test('a copy left by a boot killed after its migrations committed is the restore point', () => {
		const dir = tmp();
		const b = join(dir, 'backups');
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1)]);
		prepareMigration(db, [noop(1), noop(2)]);
		runMigrations(db, [noop(1), noop(2)]);
		let err: unknown;
		try {
			prepareMigration(db, [noop(1)]);
		} catch (e) {
			err = e;
		}
		const copy = backups(dir)[0]!;
		expect(copy).toMatch(/^pre-migrate-0001-.*\.db$/);
		expect((err as Error).message).toContain(join(b, copy));
		db.close();
	});

	test('a copy left by a boot killed mid-migration is replaced by the next successful one', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1)]);
		prepareMigration(db, [noop(1), noop(2)]);
		expect(backups(dir)).toHaveLength(1);
		const taken = guardSchema(db, [noop(1), noop(2)])!;
		runMigrations(db, [noop(1), noop(2)]);
		expect(backups(dir)).toEqual([basename(taken)]);
		db.close();
	});

	test('a foreign-lineage refusal still names a copy this build can read', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		upgrade(db, [noop(1), noop(2)]);
		upgrade(db, [noop(1), noop(2), { id: 3, name: 'dev build', up: () => {} }]);
		let err: unknown;
		try {
			prepareMigration(db, [noop(1), noop(2), noop(3)]);
		} catch (e) {
			err = e;
		}
		expect((err as Error).message).toContain('development build');
		expect((err as Error).message).toContain(join(dir, 'backups', backups(dir)[0]!));
		db.close();
	});

	test('refuses a database recording a migration this build lacks below its newest', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1), noop(2), noop(3)]);
		expect(() => prepareMigration(db, [noop(1), noop(3)])).toThrow('it records migration 2');
		db.close();
	});

	test('is a no-op for in-memory databases', () => {
		expect(prepareMigration(new Database(':memory:'))).toBeNull();
	});
});
