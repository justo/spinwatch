import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState } from '../../../db';
import type { AlertContext } from '../types';
import { driveNeverSleepsRule, sleepCount, standbyLossReason } from './driveNeverSleeps';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;
const D = 86_400;

type Db = ReturnType<typeof openMemoryDb>;

function ctx(db: Db): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10) }, now: NOW };
}

// A previous session ending 2d ago and the current one starting then.
function restartedTwoDaysAgo(db: Db): void {
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, ?)').run(
		NOW - 16 * D,
		NOW - 2 * D,
		NOW - 2 * D,
	);
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 2 * D, NOW);
}

// Slept daily before the restart, spinning ever since.
function lostStandby(db: Db, device: string, pool: string): number {
	const id = registerDisk(db, { device, pool, serial: device });
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 10 * D);
	for (let day = 9; day >= 3; day--) {
		insertState(db, device, 'STANDBY_Z', 'sleep', NOW - day * D);
		insertState(db, device, 'ACTIVE', 'spinning', NOW - day * D + 12 * H);
	}
	return id;
}

describe('driveNeverSleepsRule', () => {
	test('a whole pool that stopped sleeping after the restart raises one pool alert', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		lostStandby(db, '/dev/sda', 'tank');
		lostStandby(db, '/dev/sdb', 'tank');

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('pool:tank');
		expect(drafts[0]!.title).toBe('tank stopped sleeping after restart');
		expect(drafts[0]!.detail).toContain('Change HDD Standby');
		expect(drafts[0]!.severity).toBe('warn');
	});

	test('only some members affected → per-disk drafts', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		const sdaId = lostStandby(db, '/dev/sda', 'tank');
		registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'S-B' });
		insertState(db, '/dev/sdb', 'ACTIVE', 'spinning', NOW - 10 * D);
		insertState(db, '/dev/sdb', 'STANDBY_Z', 'sleep', NOW - 1 * D);
		insertState(db, '/dev/sdb', 'ACTIVE', 'spinning', NOW - 20 * H);

		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe(`disk:${sdaId}`);
		expect(drafts[0]!.title).toBe('/dev/sda stopped sleeping after restart');
	});

	test('standby loss excludes an absent member even with an open membership', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		const id = lostStandby(db, '/dev/sda', 'tank');
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = ?').run(NOW - H, id);
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent for a drive that never slept at all', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 10 * D);
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent for a drive currently asleep', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		lostStandby(db, '/dev/sda', 'tank');
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - H);
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent until the current session is a day old', () => {
		const db = openMemoryDb();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, ?)').run(
			NOW - 16 * D,
			NOW - 2 * H,
			NOW - 2 * H,
		);
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 2 * H, NOW);
		lostStandby(db, '/dev/sda', 'tank');
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent without enough coverage', () => {
		const db = openMemoryDb();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 1 * H, NOW);
		lostStandby(db, '/dev/sda', 'tank');
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('pool-less allowlist device reports per-disk', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		const id = lostStandby(db, '/dev/sdz', '');
		const drafts = driveNeverSleepsRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe(`disk:${id}`);
	});

	// A later restart must not clear the alert (losing its ack) or re-date the evidence.
	test('stays raised across a later restart', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		db.prepare('UPDATE daemon_sessions SET ended_at = ?, last_seen_at = ? WHERE ended_at IS NULL').run(
			NOW - H,
			NOW - H,
		);
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - H, NOW);
		lostStandby(db, '/dev/sda', 'tank');
		expect(driveNeverSleepsRule.evaluate(ctx(db)).map(d => d.key)).toEqual(['pool:tank']);
	});

	test('silent for a drive whose state cannot be read', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		lostStandby(db, '/dev/sda', 'tank');
		insertState(db, '/dev/sda', 'UNREADABLE', 'unreadable', NOW - H);
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('counts one nap once, however many sleep rows it wrote', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 10 * D);
		insertState(db, '/dev/sda', 'STANDBY', 'sleep', NOW - 5 * D);
		insertState(db, '/dev/sda', 'STANDBY_Y', 'sleep', NOW - 5 * D + H);
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - 5 * D + 2 * H);
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 4 * D);
		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		lostStandby(db, '/dev/sda', 'tank');
		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(driveNeverSleepsRule.evaluate(stale)).toEqual([]);
	});
});

describe('sleepCount', () => {
	function drive(db: Db, device: string, states: [number, 'sleep' | 'spinning' | 'unreadable'][]): number {
		const id = registerDisk(db, { device, pool: 'tank', serial: device });
		for (const [at, tier] of states) insertState(db, device, tier, tier, at);
		return id;
	}

	test.each([
		['the whole history', 0, 1000, 4],
		['from the first reading, with none before it', 100, 1000, 4],
		['from a window the drive entered asleep', 150, 1000, 3],
		['from a repeated sleep reading, still the earlier nap', 200, 1000, 3],
		['from a window the drive entered awake', 350, 1000, 3],
		['a nap starting exactly at the window start', 400, 500, 1],
		['a nap starting exactly at the window end', 450, 600, 0],
		['a nap that began before the window and ended in it', 410, 590, 0],
		['a nap after an unreadable reading', 650, 1000, 1],
		['a window after the last reading', 900, 1000, 0],
		['an empty window', 400, 400, 0],
	])('%s', (_, from, to, naps) => {
		const db = openMemoryDb();
		const id = drive(db, '/dev/sda', [
			[100, 'sleep'],
			[200, 'sleep'],
			[300, 'spinning'],
			[400, 'sleep'],
			[500, 'spinning'],
			[600, 'sleep'],
			[700, 'unreadable'],
			[800, 'sleep'],
		]);
		drive(db, '/dev/sdb', [
			[90, 'spinning'],
			[190, 'spinning'],
			[390, 'sleep'],
			[590, 'sleep'],
		]);
		expect(sleepCount(db, id, from, to)).toBe(naps);
	});
});

describe('driveNeverSleepsRule — unsupported drives (#356)', () => {
	function sas(db: Db, device: string, pool: string): number {
		const id = registerDisk(db, { device, pool, serial: `SERIAL-${device}` });
		insertState(db, device, 'UNSUPPORTED', 'unsupported', NOW - 10 * D);
		return id;
	}

	test('an unsupported pool-mate turns a whole-pool alert into per-disk ones for the ATA members', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		const sda = lostStandby(db, '/dev/sda', 'tank');
		const sdb = lostStandby(db, '/dev/sdb', 'tank');
		sas(db, '/dev/sdc', 'tank');

		const keys = driveNeverSleepsRule.evaluate(ctx(db)).map(d => d.key);
		expect(keys.sort()).toEqual([`disk:${sda}`, `disk:${sdb}`].sort());
	});

	test('a drive whose latest reading is unsupported is never lost, whatever its history', () => {
		const db = openMemoryDb();
		restartedTwoDaysAgo(db);
		const id = lostStandby(db, '/dev/sdc', 'tank');
		insertState(db, '/dev/sdc', 'UNSUPPORTED', 'unsupported', NOW - 2 * D + 60);

		expect(driveNeverSleepsRule.evaluate(ctx(db))).toEqual([]);
		expect(standbyLossReason(db, id, NOW)).toBe('unsupported');
	});
});
