import { describe, test, expect } from 'bun:test';
import { openMemoryDb } from '../db';
import { ATTRIBUTION_FAILURES_KEY, createAttributionHealth, readAttributionFailures } from './attribution-health';

function stored(db: ReturnType<typeof openMemoryDb>): Record<string, number> | null {
	const row = db.prepare('SELECT value FROM config WHERE key = ?').get(ATTRIBUTION_FAILURES_KEY) as {
		value: string;
	} | null;
	return row ? (JSON.parse(row.value) as Record<string, number>) : null;
}

describe('createAttributionHealth', () => {
	test('accumulates consecutive failures per source and stamps config', () => {
		const db = openMemoryDb();
		const health = createAttributionHealth(db);
		health.record('journal', false);
		health.record('journal', false);
		health.record('capture', false);
		expect(stored(db)).toEqual({ capture: 1, zfs: 0, txg: 0, journal: 2 });
	});

	test('a success resets only its own source', () => {
		const db = openMemoryDb();
		const health = createAttributionHealth(db);
		health.record('journal', false);
		health.record('capture', false);
		health.record('journal', true);
		expect(stored(db)).toEqual({ capture: 1, zfs: 0, txg: 0, journal: 0 });
	});

	test('repeated success writes nothing', () => {
		const db = openMemoryDb();
		const health = createAttributionHealth(db);
		health.record('zfs', true);
		expect(stored(db)).toBeNull();
	});

	test('a failed write is retried by the next outcome', () => {
		const db = openMemoryDb();
		const health = createAttributionHealth(db);
		for (let i = 0; i < 3; i++) health.record('capture', false);
		const block = (op: string) =>
			db.run(`CREATE TRIGGER fail_${op} BEFORE ${op} ON config BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
		block('UPDATE');
		block('INSERT');
		expect(() => health.record('capture', true)).toThrow();
		db.run('DROP TRIGGER fail_UPDATE');
		db.run('DROP TRIGGER fail_INSERT');
		health.record('capture', true);
		expect(stored(db)!.capture).toBe(0);
	});

	test('resumes persisted counts across recreation (restart)', () => {
		const db = openMemoryDb();
		createAttributionHealth(db).record('txg', false);
		const second = createAttributionHealth(db);
		second.record('txg', false);
		expect(stored(db)!.txg).toBe(2);
	});
});

describe('readAttributionFailures', () => {
	test('zeroes on missing or malformed input', () => {
		expect(readAttributionFailures(undefined)).toEqual({ capture: 0, zfs: 0, txg: 0, journal: 0 });
		expect(readAttributionFailures('nope')).toEqual({ capture: 0, zfs: 0, txg: 0, journal: 0 });
	});

	test('tolerates partial and junk fields', () => {
		expect(readAttributionFailures('{"journal":3,"file":-2,"zfs":"x"}')).toEqual({
			capture: 0,
			zfs: 0,
			txg: 0,
			journal: 3,
		});
	});
});
