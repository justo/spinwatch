import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from './index';
import { migrations, runMigrations, type Migration } from './migrations';
import { guardSchema, NewerSchemaError } from './premigrate';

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
const backups = (dir: string): string[] =>
	existsSync(join(dir, 'backups')) ? readdirSync(join(dir, 'backups')).filter(f => f.startsWith('pre-migrate-')) : [];

describe('guardSchema', () => {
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
		db.close();
	});

	test('keeps only the last two pre-migration backups', () => {
		const dir = tmp();
		const db = new Database(join(dir, 'a.db'), { create: true });
		runMigrations(db, [noop(1)]);
		for (let id = 2; id <= 5; id++) {
			guardSchema(db, [noop(1), noop(id)]);
			runMigrations(db, [noop(1), noop(id)]);
		}
		const kept = backups(dir);
		expect(kept).toHaveLength(2);
		expect(kept[0]).toMatch(/^pre-migrate-0003-/);
		expect(kept[1]).toMatch(/^pre-migrate-0004-/);
		db.close();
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
		expect((err as Error).message).toContain('schema 3, this build knows 2');
		expect((err as Error).message).toContain('newer image');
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

	test('is a no-op for in-memory databases', () => {
		expect(guardSchema(new Database(':memory:'))).toBeNull();
	});
});
