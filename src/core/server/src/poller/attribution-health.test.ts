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
		health.record('file', false);
		expect(stored(db)).toEqual({ file: 1, zfs: 0, txg: 0, journal: 2 });
	});

	test('a success resets only its own source', () => {
		const db = openMemoryDb();
		const health = createAttributionHealth(db);
		health.record('journal', false);
		health.record('file', false);
		health.record('journal', true);
		expect(stored(db)).toEqual({ file: 1, zfs: 0, txg: 0, journal: 0 });
	});

	test('repeated success writes nothing', () => {
		const db = openMemoryDb();
		const health = createAttributionHealth(db);
		health.record('zfs', true);
		expect(stored(db)).toBeNull();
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
		expect(readAttributionFailures(undefined)).toEqual({ file: 0, zfs: 0, txg: 0, journal: 0 });
		expect(readAttributionFailures('nope')).toEqual({ file: 0, zfs: 0, txg: 0, journal: 0 });
	});

	test('tolerates partial and junk fields', () => {
		expect(readAttributionFailures('{"journal":3,"file":-2,"zfs":"x"}')).toEqual({
			file: 0,
			zfs: 0,
			txg: 0,
			journal: 3,
		});
	});
});
