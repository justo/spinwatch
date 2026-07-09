import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState } from '../../../db';
import type { AlertContext } from '../types';
import { driveNeverSleepsRule } from './driveNeverSleeps';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;
const D = 86_400;

function ctx(db: ReturnType<typeof openMemoryDb>): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10) }, now: NOW };
}

function coverage(db: ReturnType<typeof openMemoryDb>, startedAgo = 8 * D): void {
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - startedAgo, NOW);
}

// A drive that has been spinning across the whole 3-day window (never slept).
function neverSleeps(db: ReturnType<typeof openMemoryDb>, device: string, pool: string): number {
	const id = registerDisk(db, { device, pool, serial: device });
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 8 * D);
	return id;
}

// A healthy sleeper: slept within the window.
function sleeps(db: ReturnType<typeof openMemoryDb>, device: string, pool: string): number {
	const id = registerDisk(db, { device, pool, serial: device });
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 8 * D);
	insertState(db, device, 'STANDBY_Z', 'sleep', NOW - 1 * D);
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 20 * H);
	return id;
}

describe('driveNeverSleepsRule', () => {
	test('a single-member pool that never slept raises one pool-level alert', () => {
		const db = openMemoryDb();
		coverage(db);
		neverSleeps(db, '/dev/sda', 'tank');

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('pool:tank');
		expect(drafts[0]!.title).toBe('tank has not slept in 3 days');
		expect(drafts[0]!.severity).toBe('warn');
	});

	test('all members of a pool affected → a single combined pool alert', () => {
		const db = openMemoryDb();
		coverage(db);
		neverSleeps(db, '/dev/sda', 'bulkpool');
		neverSleeps(db, '/dev/sdb', 'bulkpool');
		neverSleeps(db, '/dev/sdc', 'bulkpool');

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('pool:bulkpool');
		expect((drafts[0]!.context as { scope: string }).scope).toBe('pool');
	});

	test('only some members affected → per-disk drafts for the stragglers', () => {
		const db = openMemoryDb();
		coverage(db);
		const sdaId = neverSleeps(db, '/dev/sda', 'tank');
		sleeps(db, '/dev/sdb', 'tank'); // healthy member

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe(`disk:${sdaId}`);
		expect((drafts[0]!.context as { scope: string }).scope).toBe('disk');
	});

	test('pool-less allowlist device reports per-disk', () => {
		const db = openMemoryDb();
		coverage(db);
		const id = registerDisk(db, { device: '/dev/sdz', serial: 'S-Z' }); // pool ''
		insertState(db, '/dev/sdz', 'ACTIVE', 'spinning', NOW - 8 * D);

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe(`disk:${id}`);
	});

	test('standby-lost diagnosis when the whole pool slept before the restart', () => {
		const db = openMemoryDb();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, ?)').run(
			NOW - 16 * D,
			NOW - 2 * D,
			NOW - 2 * D,
		);
		coverage(db, 2 * D); // current session started 2d ago
		const id = registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 10 * D);
		for (let day = 9; day >= 3; day--) {
			insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - day * D);
			insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - day * D + 12 * H);
		}
		void id;

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.title).toBe('tank stopped sleeping after restart');
		expect(drafts[0]!.detail).toContain('hdparm');
	});

	test('silent when the pool slept within the window', () => {
		const db = openMemoryDb();
		coverage(db);
		sleeps(db, '/dev/sda', 'tank');
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent for a drive currently asleep (long nap, no transitions)', () => {
		const db = openMemoryDb();
		coverage(db);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - 5 * D);
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent without enough coverage', () => {
		const db = openMemoryDb();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 1 * H, NOW);
		neverSleeps(db, '/dev/sda', 'tank');
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		coverage(db);
		neverSleeps(db, '/dev/sda', 'tank');
		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(driveNeverSleepsRule.evaluate(stale)).toEqual([]);
	});
});
