import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState } from '../../../db';
import type { AlertContext } from '../types';
import { observePoolSleep, poolStoppedSleepingRule } from './poolStoppedSleeping';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;
const D = 86_400;

function ctx(db: ReturnType<typeof openMemoryDb>): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10) }, now: NOW };
}

// Full coverage across the 7-day evaluation horizon.
function fullCoverage(db: ReturnType<typeof openMemoryDb>): void {
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 8 * D, NOW);
}

// A drive that slept nightly through the baseline, then stopped 24h ago.
function seedCollapsed(db: ReturnType<typeof openMemoryDb>, device: string): void {
	registerDisk(db, { device, pool: 'tank', serial: device });
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 8 * D);
	for (let day = 7; day >= 2; day--) {
		insertState(db, device, 'STANDBY_Z', 'sleep', NOW - day * D + 2 * H); // sleeps 12h/day
		insertState(db, device, 'ACTIVE', 'spinning', NOW - day * D + 14 * H);
	}
	// Last 24h: spinning throughout (no sleep transitions).
}

// A drive with the same nightly pattern continuing through the current window.
function seedHealthy(db: ReturnType<typeof openMemoryDb>, device: string): void {
	registerDisk(db, { device, pool: 'tank', serial: device });
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 8 * D);
	for (let day = 7; day >= 1; day--) {
		insertState(db, device, 'STANDBY_Z', 'sleep', NOW - day * D + 2 * H);
		insertState(db, device, 'ACTIVE', 'spinning', NOW - day * D + 14 * H);
	}
	insertState(db, device, 'STANDBY_Z', 'sleep', NOW - 20 * H);
	insertState(db, device, 'ACTIVE', 'spinning', NOW - 8 * H);
}

describe('poolStoppedSleepingRule', () => {
	test('raises warn when a well-sleeping pool collapses to zero sleep', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		seedCollapsed(db, '/dev/sda');

		const drafts = poolStoppedSleepingRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe('tank');
		expect(drafts[0]!.severity).toBe('warn');
		expect(drafts[0]!.title).toBe('tank has stopped sleeping');
		expect((drafts[0]!.context as { baseline_share: number }).baseline_share).toBeGreaterThan(0.15);
	});

	test('a drive pulled while spinning no longer determines the pool sleep share', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		seedCollapsed(db, '/dev/sda');
		seedHealthy(db, '/dev/sdb');
		expect(poolStoppedSleepingRule.evaluate(ctx(db))).toHaveLength(1);
		db.prepare("UPDATE disks SET last_seen_at = ? WHERE serial = '/dev/sda'").run(NOW - D);
		expect(poolStoppedSleepingRule.evaluate(ctx(db))).toEqual([]);
		expect(observePoolSleep(ctx(db), true).pools[0]!.current).toBeGreaterThan(0);
		db.prepare('UPDATE disks SET last_seen_at = ?').run(NOW - D);
		expect(observePoolSleep(ctx(db), true).pools).toEqual([]);
	});

	test('silent while the pool keeps sleeping (stable pattern)', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		seedHealthy(db, '/dev/sda');
		expect(poolStoppedSleepingRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent for a pool that never slept — not a change', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 8 * D); // spinning forever
		expect(poolStoppedSleepingRule.evaluate(ctx(db))).toEqual([]);
	});

	test('one insomniac member keeps the whole pool silent (min-member bound)', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		seedCollapsed(db, '/dev/sda');
		// Second member never slept → pool baseline min is ~0 → no baseline to lose.
		registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'S-B' });
		insertState(db, '/dev/sdb', 'ACTIVE', 'spinning', NOW - 8 * D);
		expect(poolStoppedSleepingRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent without enough coverage to judge', () => {
		const db = openMemoryDb();
		// Only 2h of coverage in the current window, none in baseline.
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(NOW - 2 * H, NOW);
		seedCollapsed(db, '/dev/sda');
		expect(poolStoppedSleepingRule.evaluate(ctx(db))).toEqual([]);
	});

	test('silent for a member without history predating the baseline window', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 2 * D); // first seen mid-baseline
		expect(poolStoppedSleepingRule.evaluate(ctx(db))).toEqual([]);
	});

	test('suppressed while probe contact is stale', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		seedCollapsed(db, '/dev/sda');
		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(poolStoppedSleepingRule.evaluate(stale)).toEqual([]);
	});
});

describe('poolStoppedSleepingRule — unsupported drives (#356)', () => {
	function sas(db: ReturnType<typeof openMemoryDb>, device: string): void {
		registerDisk(db, { device, pool: 'tank', serial: `SERIAL-${device}` });
		insertState(db, device, 'UNSUPPORTED', 'unsupported', NOW - 8 * D);
	}

	test('a pool with an unsupported member is never reported asleep, from its ATA members or otherwise', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		seedHealthy(db, '/dev/sda');
		sas(db, '/dev/sdc');

		const obs = observePoolSleep(ctx(db), true).pools.find(p => p.pool === 'tank')!;
		expect(obs).toMatchObject({ current: null, baseline: null, unsupported: 1, raises: false });
	});

	test('nor raised as having stopped sleeping', () => {
		const db = openMemoryDb();
		fullCoverage(db);
		seedCollapsed(db, '/dev/sda');
		sas(db, '/dev/sdc');
		expect(poolStoppedSleepingRule.evaluate(ctx(db))).toEqual([]);
	});
});
