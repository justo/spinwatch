import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState } from '../../../db';
import type { AlertContext } from '../types';
import { poolMemberNotSleepingRule } from './poolMemberNotSleeping';

const NOW = Math.floor(Date.now() / 1000);
const H = 3600;
const D = 86_400;

type Db = ReturnType<typeof openMemoryDb>;

function ctx(db: Db): AlertContext {
	return { db, config: { probe_last_contact: String(NOW - 10) }, now: NOW };
}

function observedSince(db: Db, since: number): void {
	db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at) VALUES (?, ?)').run(since, NOW);
}

function member(db: Db, device: string, pool: string, joinedAt = NOW - 10 * D): number {
	const id = registerDisk(db, { device, pool, serial: device });
	db.prepare('UPDATE pool_memberships SET joined_at = ? WHERE disk_id = ?').run(joinedAt, id);
	insertState(db, device, 'ACTIVE', 'spinning', joinedAt);
	return id;
}

// One nap per entry in `hoursAgo`, each lasting an hour.
function naps(db: Db, device: string, hoursAgo: number[]): void {
	for (const h of hoursAgo) {
		insertState(db, device, 'STANDBY_Z', 'sleep', NOW - h * H);
		insertState(db, device, 'ACTIVE', 'spinning', NOW - h * H + H);
	}
}

describe('poolMemberNotSleepingRule', () => {
	test('a member that never slept while its pool-mates did raises for that member', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const sda = member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		member(db, '/dev/sdc', 'tank');
		naps(db, '/dev/sdb', [30, 20, 10, 5, 3, 1]);
		naps(db, '/dev/sdc', [30, 25, 20, 10, 5, 3, 1]);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.key).toBe(`disk:${sda}`);
		expect(drafts[0]!.title).toBe("/dev/sda isn't sleeping like the rest of tank");
		expect(drafts[0]!.detail).toBe(
			"/dev/sda has not reached standby in the last 48 hours. The other 2 members of tank slept 6 and 7 times over the same window. Compare its HDD Standby setting in TrueNAS with its pool-mates'.",
		);
	});

	test('a freshly swapped-in drive fires within hours, timed from when it joined', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const sdb = member(db, '/dev/sdb', 'tank', NOW - 14 * H);
		member(db, '/dev/sda', 'tank');
		naps(db, '/dev/sda', [8, 4]);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts.map(d => d.key)).toEqual([`disk:${sdb}`]);
		expect(drafts[0]!.detail).toContain('since it joined tank 14 hours ago');
		expect(drafts[0]!.detail).toContain('Its pool-mate in tank slept 2 times');
	});

	test('silent until the member has been watched long enough', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sdb', 'tank', NOW - 6 * H);
		member(db, '/dev/sda', 'tank');
		naps(db, '/dev/sda', [5, 3, 2]);

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('a single nap from a peer is not enough evidence', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [10]);

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('names only the peers that slept when some did not', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		member(db, '/dev/sdc', 'tank');
		naps(db, '/dev/sdc', [10, 5, 2]);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(2);
		expect(drafts[0]!.detail).toContain('1 of the other 2 members of tank slept 3 times');
	});

	test('silent when every member stayed awake — nothing shows standby was reachable', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('a single-member pool has no peers and is skipped', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'pool2');
		naps(db, '/dev/sdb', [10, 5, 2]);

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('a member asleep at the start of the window, or now, is not flagged', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - 50 * H);
		naps(db, '/dev/sdb', [10, 5, 2]);

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('a member whose power state was never readable is unknown, not awake', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		db.prepare('UPDATE pool_memberships SET joined_at = ?').run(NOW - 10 * D);
		insertState(db, '/dev/sda', '', 'unreadable', NOW - 10 * D);
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [10, 5, 2]);

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('silent when SpinWatch observed under half the window', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 20 * H);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [10, 5, 2]);

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('defers to drive_never_sleeps for a member that lost standby at a restart', () => {
		const db = openMemoryDb();
		db.prepare('INSERT INTO daemon_sessions (started_at, last_seen_at, ended_at) VALUES (?, ?, ?)').run(
			NOW - 16 * D,
			NOW - 3 * D,
			NOW - 3 * D,
		);
		observedSince(db, NOW - 3 * D);
		member(db, '/dev/sda', 'tank', NOW - 15 * D);
		for (let day = 9; day >= 4; day--) {
			insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - day * D);
			insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - day * D + 12 * H);
		}
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [10, 5, 2]);

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
	});

	test('states the configured HDD Standby, naming the sleeping peers’ value as the target', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		member(db, '/dev/sdc', 'tank');
		registerDisk(db, { device: '/dev/sda', serial: '/dev/sda', pool: 'tank', hdd_standby: 'ALWAYS ON' });
		registerDisk(db, { device: '/dev/sdb', serial: '/dev/sdb', pool: 'tank', hdd_standby: '30' });
		registerDisk(db, { device: '/dev/sdc', serial: '/dev/sdc', pool: 'tank', hdd_standby: '30' });
		naps(db, '/dev/sdb', [10, 5, 2]);
		naps(db, '/dev/sdc', [10, 5, 2]);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts).toHaveLength(1);
		expect(drafts[0]!.detail).toEndWith(
			'/dev/sda is set to Always On in TrueNAS; its pool-mates are set to 30 minutes.',
		);
		expect(drafts[0]!.context).toMatchObject({ hdd_standby: 'ALWAYS ON', peer_hdd_standby: ['30', '30'] });
	});

	test('says so when the setting already matches, rather than blaming it', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		registerDisk(db, { device: '/dev/sda', serial: '/dev/sda', pool: 'tank', hdd_standby: '30' });
		registerDisk(db, { device: '/dev/sdb', serial: '/dev/sdb', pool: 'tank', hdd_standby: '30' });
		naps(db, '/dev/sdb', [10, 5, 2]);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts[0]!.detail).toEndWith("Its HDD Standby setting already matches its pool-mates' (30 minutes).");
	});

	test('falls back to the generic advice when a sleeping peer’s setting is unknown', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		registerDisk(db, { device: '/dev/sda', serial: '/dev/sda', pool: 'tank', hdd_standby: 'ALWAYS ON' });
		naps(db, '/dev/sdb', [10, 5, 2]);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts[0]!.detail).toEndWith("Compare its HDD Standby setting in TrueNAS with its pool-mates'.");
	});

	test('silent while the probe is not recording', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [10, 5, 2]);

		const stale = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };
		expect(poolMemberNotSleepingRule.evaluate(stale)).toHaveLength(0);
	});
});
