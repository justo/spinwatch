import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake } from '../index';
import { getDiskById, listActiveDisks } from './disks';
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
