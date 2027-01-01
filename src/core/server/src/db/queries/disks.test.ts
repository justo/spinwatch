import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertState, insertWake } from '../index';
import { getDiskById, listActiveDisks, observedStates } from './disks';
import type { DriveProfile } from '@spinwatch/shared';

const NOW = Math.floor(Date.now() / 1000);

type ListedDisk = { serial: string | null; present: boolean; last_seen_at: number | null };

function list(db: ReturnType<typeof openMemoryDb>, cutoff: number | null): ListedDisk[] {
	return listActiveDisks(db, cutoff) as ListedDisk[];
}

function only(db: ReturnType<typeof openMemoryDb>, cutoff: number | null): ListedDisk {
	const rows = list(db, cutoff);
	if (rows.length !== 1) throw new Error(`expected one disk, got ${rows.length}`);
	return rows[0] as ListedDisk;
}

describe('listActiveDisks presence', () => {
	test('a drive the probe still reports is present', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });

		const disk = only(db, NOW - 150);
		expect(disk.present).toBe(true);
		expect(disk.last_seen_at).toBeGreaterThan(0);
	});

	// The membership stays open when a drive is pulled (#60), so it is still
	// listed — `present` is the only thing that says it left.
	test('a drive whose reports stopped is listed, but absent', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE serial = ?').run(NOW - 86_400, 'SERIAL123');

		const disk = only(db, NOW - 150);
		expect(disk.present).toBe(false);
		expect(disk.last_seen_at).toBe(NOW - 86_400);
	});

	test('reports nothing absent when handed no cutoff (the probe is not recording)', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE serial = ?').run(NOW - 86_400, 'SERIAL123');

		expect(only(db, null).present).toBe(true);
	});

	test('a replacement on a different device path does not revive the drive it replaced', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'OLD123' });
		db.prepare('UPDATE disks SET last_seen_at = ? WHERE serial = ?').run(NOW - 86_400, 'OLD123');
		registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'NEW456' });

		const byPresence = Object.fromEntries(list(db, NOW - 150).map(d => [d.serial, d.present]));
		expect(byPresence).toEqual({ OLD123: false, NEW456: true });
	});
});

test('lists the TrueNAS settings last reported for each drive, including missing values', () => {
	const db = openMemoryDb();
	const drive = { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' };
	registerDisk(db, { ...drive, hdd_standby: '30', adv_power_mgmt: 'DISABLED' });
	expect(only(db, null)).toMatchObject({ hdd_standby: '30', adv_power_mgmt: 'DISABLED' });

	registerDisk(db, { ...drive, hdd_standby: null, adv_power_mgmt: '128' });
	expect(only(db, null)).toMatchObject({ hdd_standby: null, adv_power_mgmt: '128' });
});

describe('disk profile', () => {
	test('each listed disk carries what hdddb knows about its model', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123', model: 'ST16000NM001G-2KK103' });
		const [disk] = listActiveDisks(db, null) as { profile: DriveProfile }[];
		expect(disk?.profile.name).toBe('Seagate Exos X16');
		expect(disk?.profile.power_mgmt).toBe('epc');
	});

	test('a disk with no model gets the generic profile', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		expect(getDiskById(db, 1, null)).toMatchObject({ profile: { generic: true } });
	});
});

describe('listActiveDisks wake counts', () => {
	// The Drives page column reads "24h": a since-midnight count disagreed with the dashboard (#290).
	test('counts the last 24 hours, not since midnight', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', serial: 'S1', pool: 'tank' });
		for (const ago of [60, 20 * 3600, 23.9 * 3600, 25 * 3600]) {
			insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: Math.round(NOW - ago) });
		}
		expect(listActiveDisks(db, null)[0]).toMatchObject({ wake_count_24h: 3, wake_count_7d: 4 });
	});
});

describe('vdev role', () => {
	test('each disk carries its role and vdev from the pool snapshot, null before there is one', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'A' });
		registerDisk(db, { device: '/dev/sdh', pool: 'tank', serial: 'H' });
		const before = listActiveDisks(db, null) as { vdev_class: string | null }[];
		expect(before.every(d => d.vdev_class === null)).toBe(true);

		const status = {
			tank: {
				health: 'ONLINE',
				vdevs: [
					{ device: '/dev/sda1', state: 'ONLINE', class: 'data', group: 'raidz2-0' },
					{ device: '/dev/sdh1', state: 'ONLINE', class: 'cache' },
				],
			},
		};
		db.prepare("INSERT INTO config (key, value, updated_at) VALUES ('pool_status', ?, unixepoch())").run(
			JSON.stringify(status),
		);
		const rows = listActiveDisks(db, null) as { device: string; vdev_class: string; vdev_group: string | null }[];
		const by = Object.fromEntries(rows.map(r => [r.device, [r.vdev_class, r.vdev_group]]));
		expect(by).toEqual({ '/dev/sda': ['data', 'raidz2-0'], '/dev/sdh': ['cache', null] });

		// An older probe sends no class or group: unknown, never a single-disk vdev.
		db.prepare("UPDATE config SET value = ? WHERE key = 'pool_status'").run(
			JSON.stringify({ tank: { health: 'ONLINE', vdevs: [{ device: '/dev/sda1', state: 'ONLINE' }] } }),
		);
		const old = listActiveDisks(db, null) as { device: string; vdev_class: string | null; vdev_group: string | null }[];
		expect(old.find(r => r.device === '/dev/sda')).toMatchObject({ vdev_class: null, vdev_group: null });
	});

	test('a member whose leaf zpool names by an unresolved path keeps its role', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'A' });
		registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: 'C' });
		const status = {
			tank: {
				health: 'DEGRADED',
				vdevs: [
					{ device: '/dev/sda1', state: 'ONLINE', class: 'data', group: 'raidz2-0' },
					{ device: '/dev/disk/by-partuuid/0000', state: 'FAULTED', class: 'data', group: 'raidz2-0' },
				],
			},
		};
		db.prepare("INSERT INTO config (key, value, updated_at) VALUES ('pool_status', ?, unixepoch())").run(
			JSON.stringify(status),
		);
		const rows = listActiveDisks(db, null) as { device: string; vdev_group: string | null }[];
		expect(rows.find(r => r.device === '/dev/sdc')?.vdev_group).toBe('raidz2-0');
	});

	test('a pulled member never takes the role of an unresolved cache leaf', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'A' });
		registerDisk(db, { device: '/dev/sdc', pool: 'tank', serial: 'C' });
		const status = {
			tank: {
				health: 'DEGRADED',
				vdevs: [
					{ device: '/dev/sda1', state: 'ONLINE', class: 'data', group: 'mirror-0' },
					{ device: '/dev/disk/by-partuuid/0000', state: 'REMOVED', class: 'cache', group: '' },
				],
			},
		};
		db.prepare("INSERT INTO config (key, value, updated_at) VALUES ('pool_status', ?, unixepoch())").run(
			JSON.stringify(status),
		);
		const rows = listActiveDisks(db, null) as { device: string; vdev_class: string | null }[];
		expect(rows.find(r => r.device === '/dev/sdc')?.vdev_class).toBeNull();
	});
});

describe('observedStates', () => {
	const DAY = 86_400;
	const drive = () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'SERIAL123' });
		return db;
	};

	test('lists each power level from the last 30 days once', () => {
		const db = drive();
		insertState(db, '/dev/sda', 'STANDBY_Z', 'sleep', NOW - 50 * DAY);
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 40 * DAY);
		insertState(db, '/dev/sda', 'IDLE_B', 'spinning', NOW - 5 * DAY);
		insertState(db, '/dev/sda', 'ACTIVE or IDLE', 'spinning', NOW - 4 * DAY);
		insertState(db, '/dev/sda', 'IDLE_B', 'spinning', NOW - 3 * DAY);
		// ACTIVE was still in force when the window opened; STANDBY_Z had ended.
		expect(observedStates(db, 1, NOW).sort()).toEqual(['ACTIVE', 'IDLE_B']);
	});

	test('a drive asleep since before the window still lists that level', () => {
		const db = drive();
		insertState(db, '/dev/sda', 'STANDBY', 'sleep', NOW - 90 * DAY);
		expect(observedStates(db, 1, NOW)).toEqual(['STANDBY']);
	});

	test('does not carry in a level from a drive missing for the whole window', () => {
		const db = drive();
		insertState(db, '/dev/sda', 'ACTIVE', 'spinning', NOW - 50 * DAY);
		db.run('UPDATE disks SET last_seen_at = ?', [NOW - 45 * DAY]);
		expect(observedStates(db, 1, NOW)).toEqual([]);
		db.run('UPDATE disks SET last_seen_at = NULL');
		expect(observedStates(db, 1, NOW)).toEqual(['ACTIVE']);
	});

	test('leaves out readings that name no power level, and other drives', () => {
		const db = drive();
		registerDisk(db, { device: '/dev/sdb', pool: 'tank', serial: 'SERIAL456' });
		insertState(db, '/dev/sdb', 'ACTIVE', 'spinning', NOW - DAY);
		insertState(db, '/dev/sda', 'UNREADABLE', 'unreadable', NOW - 3 * DAY);
		insertState(db, '/dev/sda', 'UNMONITORED', 'unreadable', NOW - 2 * DAY);
		insertState(db, '/dev/sda', 'UNSUPPORTED', 'unsupported', NOW - DAY);
		expect(observedStates(db, 1, NOW)).toEqual([]);
	});
});
