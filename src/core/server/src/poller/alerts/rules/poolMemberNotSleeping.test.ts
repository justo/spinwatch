import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState } from '../../../db';
import type { AlertContext } from '../types';
import { observePeers, poolMemberNotSleepingRule } from './poolMemberNotSleeping';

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
		expect(drafts[0]!.title).toBe('No standby while other pool members enter it');
		expect(drafts[0]!.detail).toBe(
			"No standby in 48h; other pool members entered standby 6 and 7 times. Compare its HDD Standby with the other pool members'.",
		);
		expect(drafts[0]).toMatchObject({ diskId: sda, pool: 'tank', surface: 'inline' });
	});

	test('a pulled disk cannot raise an alert or supply the naps that trigger one', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const awake = member(db, '/dev/sda', 'tank');
		const sleeper = member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [30, 20, 10]);
		const stamp = db.prepare('UPDATE disks SET last_seen_at = ? WHERE id = ?');
		stamp.run(NOW - H, awake);
		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toEqual([]);
		stamp.run(NOW, awake);
		expect(poolMemberNotSleepingRule.evaluate(ctx(db)).map(d => d.diskId)).toEqual([awake]);
		stamp.run(NOW - H, sleeper);
		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toEqual([]);
	});

	test('a freshly swapped-in drive fires within hours, timed from when it joined', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const sdb = member(db, '/dev/sdb', 'tank', NOW - 14 * H);
		member(db, '/dev/sda', 'tank');
		naps(db, '/dev/sda', [8, 4]);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts.map(d => d.key)).toEqual([`disk:${sdb}`]);
		expect(drafts[0]!.detail).toContain('since joining 14h ago');
		expect(drafts[0]!.detail).toContain('the other pool member entered standby 2 times');
	});

	test('a device path change inside the pool does not restart the watch', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const sda = member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [30, 20, 10, 5, 3, 1]);
		registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: '/dev/sda' }, NOW - H);
		registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: '/dev/sda' }, NOW);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts.map(d => d.key)).toEqual([`disk:${sda}`]);
		expect(drafts[0]!.detail).toContain('No standby in 48h');
	});

	test('counts peer naps only during its current stay in the same pool', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const first = member(db, '/dev/sda', 'tank');
		const peer = member(db, '/dev/sdb', 'pool2');
		naps(db, '/dev/sdb', [30, 20, 4]);
		registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: '/dev/sdb' }, NOW - 10 * H);
		registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: '/dev/sdb' }, NOW - 2 * H);
		registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: '/dev/sdb' }, NOW);

		expect(observePeers(ctx(db), true).find(d => d.diskId === first)).toMatchObject({
			outcome: 'peers_did_not_sleep',
			peers: [{ diskId: peer, naps: 1 }],
		});
	});

	test('a same-second pool move breaks the stay in the original pool', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const moved = member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		naps(db, '/dev/sdb', [30, 20, 4]);
		registerDisk(db, { device: '/dev/sda', pool: 'pool2', serial: '/dev/sda' }, NOW - H);
		registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: '/dev/sda' }, NOW - H);
		registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: '/dev/sda' }, NOW);

		expect(observePeers(ctx(db), true).find(d => d.diskId === moved)).toMatchObject({
			joinedAt: NOW - H,
			outcome: 'too_soon',
		});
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
		expect(drafts[0]!.detail).toContain('1 of 2 other pool members entered standby 3 times');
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

	test('a cache or log device is neither judged against data members nor their evidence', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		member(db, '/dev/sdh', 'tank');
		member(db, '/dev/sde', 'tank');
		naps(db, '/dev/sda', [10, 5, 2]);
		naps(db, '/dev/sdb', [9, 4, 1]);
		naps(db, '/dev/sde', [8, 3]);
		const leaf = (device: string, cls: string) => ({ device, state: 'ONLINE', class: cls });
		const c = ctx(db);
		c.config.pool_status = JSON.stringify({
			tank: {
				health: 'ONLINE',
				vdevs: [
					leaf('/dev/sda1', 'data'),
					leaf('/dev/sdb1', 'data'),
					leaf('/dev/sdh1', 'cache'),
					leaf('/dev/sde1', 'log'),
				],
			},
		});

		expect(poolMemberNotSleepingRule.evaluate(c)).toHaveLength(0);
		expect(observePeers(c, true)).toHaveLength(2);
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

	test('defers to standby_disabled for a member set to Always On', () => {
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

		// standby_disabled names it, with the pool-mates' value, from registration.
		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toHaveLength(0);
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
		expect(drafts[0]!.detail).toEndWith('HDD Standby already matches (30 min).');
	});

	test('falls back to the generic advice when a sleeping peer’s setting is unknown', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		registerDisk(db, { device: '/dev/sda', serial: '/dev/sda', pool: 'tank', hdd_standby: '30' });
		naps(db, '/dev/sdb', [10, 5, 2]);

		const drafts = poolMemberNotSleepingRule.evaluate(ctx(db));
		expect(drafts[0]!.detail).toEndWith("Compare its HDD Standby with the other pool members'.");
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

	test('a paused tick does no per-member work', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		member(db, '/dev/sda', 'tank');
		member(db, '/dev/sdb', 'tank');
		const paused = { db, config: { probe_last_contact: String(NOW - 3600) }, now: NOW };

		expect(observePeers(paused)).toEqual([]);
		expect(observePeers(paused, true).map(o => o.outcome)).toEqual(['not_recording', 'not_recording']);
	});
});

describe('poolMemberNotSleepingRule — unsupported drives (#356)', () => {
	function sas(db: Db, device: string, pool: string): number {
		const id = member(db, device, pool);
		insertState(db, device, 'UNSUPPORTED', 'unsupported', NOW - 10 * D + 60);
		return id;
	}

	test('an unsupported member is never raised, however much its pool-mates sleep', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const sdc = sas(db, '/dev/sdc', 'tank');
		member(db, '/dev/sda', 'tank');
		naps(db, '/dev/sda', [30, 20, 10, 5]);

		expect(poolMemberNotSleepingRule.evaluate(ctx(db))).toEqual([]);
		expect(observePeers(ctx(db), true).find(o => o.diskId === sdc)!.outcome).toBe('unsupported');
	});

	test('an unsupported pool-mate is not a peer to compare against', () => {
		const db = openMemoryDb();
		observedSince(db, NOW - 10 * D);
		const sda = member(db, '/dev/sda', 'tank');
		const sdb = member(db, '/dev/sdb', 'tank');
		sas(db, '/dev/sdc', 'tank');
		naps(db, '/dev/sdb', [30, 20, 10]);

		const o = observePeers(ctx(db), true).find(p => p.diskId === sda)!;
		expect(o.outcome).toBe('raises');
		expect(o.peers.map(p => p.diskId)).toEqual([sdb]);
	});
});
