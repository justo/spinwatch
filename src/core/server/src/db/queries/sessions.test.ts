import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '..';
import { endAllSessions, sessionStore } from './sessions';

const now = () => Math.floor(Date.now() / 1000);

describe('sessionStore (#492)', () => {
	test('a created session exists until it is ended, and ending one leaves the others', () => {
		const db = openMemoryDb();
		const store = sessionStore(db);
		const a = store.create(now() + 3600);
		const b = store.create(now() + 3600);
		expect(a).not.toBe(b);
		store.end(a);
		expect(store.exists(a)).toBe(false);
		expect(store.exists(b)).toBe(true);
	});

	test('stores only a hash of the id', () => {
		const db = openMemoryDb();
		const id = sessionStore(db).create(now() + 3600);
		const rows = db.query('SELECT id_hash FROM sessions').all() as { id_hash: string }[];
		expect(rows).toHaveLength(1);
		expect(rows[0]!.id_hash).not.toContain(id);
	});

	test('an expired session does not exist, and the next sign-in prunes it', () => {
		const db = openMemoryDb();
		const store = sessionStore(db);
		const old = store.create(now() - 1);
		expect(store.exists(old)).toBe(false);
		store.create(now() + 3600);
		expect((db.query('SELECT COUNT(*) AS n FROM sessions').get() as { n: number }).n).toBe(1);
	});

	test('endAllSessions ends every one', () => {
		const db = openMemoryDb();
		const store = sessionStore(db);
		const a = store.create(now() + 3600);
		const b = store.create(now() + 3600);
		endAllSessions(db);
		expect(store.exists(a)).toBe(false);
		expect(store.exists(b)).toBe(false);
	});
});
