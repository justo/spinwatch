import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../db';
import { parentDevice, vdevReadingsByDisk, applyVdevState } from './vdevState';
import type { PoolHealth } from './probe-client';

// Counters ride with every reading; most tests here are about state, so this
// keeps them from restating three zeroes each time.
const reading = (state: string, note = '', counts: Partial<{ read: number; write: number; cksum: number }> = {}) => ({
	state,
	note,
	read: counts.read ?? 0,
	write: counts.write ?? 0,
	cksum: counts.cksum ?? 0,
});

describe('parentDevice', () => {
	// zpool names members by partition; SpinWatch keys drives by whole disk.
	test.each([
		['/dev/sda1', '/dev/sda'],
		['/dev/sdf1', '/dev/sdf'],
		['/dev/sda', '/dev/sda'],
		['/dev/nvme0n1p2', '/dev/nvme0n1'],
		['/dev/nvme0n1', '/dev/nvme0n1'],
		['/dev/mmcblk0p1', '/dev/mmcblk0'],
		['/dev/md0p1', '/dev/md0'],
		['/dev/loop0p1', '/dev/loop0'],
	])('%s → %s', (input, want) => {
		expect(parentDevice(input)).toBe(want);
	});

	// Must agree with the probe's Go helper of the same name, or a vdev never
	// finds its drive and the whole feature silently does nothing.
	test('matches the probe: a bare disk is left alone', () => {
		expect(parentDevice('/dev/sdaa')).toBe('/dev/sdaa');
	});
});

describe('vdevReadingsByDisk', () => {
	const pools: PoolHealth[] = [
		{
			name: 'pool2',
			health: 'DEGRADED',
			vdevs: [
				{ device: '/dev/sda1', state: 'FAULTED', read: 86, write: 0, cksum: 23, note: 'too many errors' },
				{ device: '/dev/sdc1', state: 'ONLINE', read: 0, write: 0, cksum: 0 },
			],
		},
	];

	test('keys readings by whole disk, not partition', () => {
		const got = vdevReadingsByDisk(pools);
		expect(got.get('/dev/sda')).toEqual(reading('FAULTED', 'too many errors', { read: 86, cksum: 23 }));
		expect(got.get('/dev/sdc')).toEqual(reading('ONLINE'));
		expect(got.has('/dev/sda1')).toBe(false);
	});

	// A probe predating #209 sends no vdev list. That is "no opinion", and must
	// not be mistaken for "every drive is fine".
	test('an older probe contributes nothing rather than a healthy reading', () => {
		expect(vdevReadingsByDisk([{ name: 'pool2', health: 'ONLINE' }]).size).toBe(0);
	});
});

describe('applyVdevState', () => {
	function db() {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		registerDisk(d, { device: '/dev/sdc', pool: 'pool2', serial: 'S-C' });
		return d;
	}
	const read = (d: ReturnType<typeof db>, serial: string) =>
		d.prepare('SELECT vdev_state, vdev_note FROM disks WHERE serial = ?').get(serial) as {
			vdev_state: string;
			vdev_note: string;
		};

	test('stamps state and note onto the matching disk', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'too many errors')]]));
		expect(read(d, 'S-A')).toEqual({ vdev_state: 'FAULTED', vdev_note: 'too many errors' });
	});

	test('leaves unmentioned disks untouched', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', '')]]));
		expect(read(d, 'S-C').vdev_state).toBe('');
	});

	// Absence means the pool's status could not be read — not that a previously
	// faulted drive recovered. Clearing on absence would make a failing drive
	// flicker back to healthy every time a zpool call failed.
	test('an empty reading set clears nothing', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'x')]]));
		applyVdevState(d, new Map());
		expect(read(d, 'S-A').vdev_state).toBe('FAULTED');
	});

	test('a later reading overwrites an earlier one', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'x')]]));
		applyVdevState(d, new Map([['/dev/sda', reading('ONLINE', '')]]));
		expect(read(d, 'S-A')).toEqual({ vdev_state: 'ONLINE', vdev_note: '' });
	});

	// Counters are stored so the UI can say how bad it got. They never grade
	// severity — that is the state string's job — but "FAULTED" with 86 read
	// errors reads very differently from "FAULTED" with none.
	test('stamps the error counters alongside the state', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'too many errors', { read: 86, cksum: 23 })]]));
		expect(d.prepare('SELECT vdev_read, vdev_write, vdev_cksum FROM disks WHERE serial = ?').get('S-A')).toEqual({
			vdev_read: 86,
			vdev_write: 0,
			vdev_cksum: 23,
		});
	});

	test('a recovered drive has its counters cleared with its state', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'x', { read: 86, cksum: 23 })]]));
		applyVdevState(d, new Map([['/dev/sda', reading('ONLINE')]]));
		expect(d.prepare('SELECT vdev_read, vdev_cksum FROM disks WHERE serial = ?').get('S-A')).toEqual({
			vdev_read: 0,
			vdev_cksum: 0,
		});
	});

	test('a device with no disk row is ignored, not an error', () => {
		const d = db();
		expect(() => applyVdevState(d, new Map([['/dev/sdz', reading('FAULTED', '')]]))).not.toThrow();
	});
});

describe('vdev state across a pool change', () => {
	// A faulted drive that gets pulled reports with no pool on the next tick, so
	// no vdev list ever mentions it again and applyVdevState never touches it.
	// Left alone it stays FAULTED forever and the UI tints a red timeline for a
	// pool the drive is not in.
	test('leaving a pool clears the reading', () => {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'too many errors', { read: 86, cksum: 23 })]]));

		registerDisk(d, { device: '/dev/sda', pool: null, serial: 'S-A' });

		expect(
			d.prepare('SELECT vdev_state, vdev_note, vdev_read, vdev_cksum FROM disks WHERE serial = ?').get('S-A'),
		).toEqual({ vdev_state: '', vdev_note: '', vdev_read: 0, vdev_cksum: 0 });
	});

	test('a reading survives a poll that changes nothing', () => {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		applyVdevState(d, new Map([['/dev/sda', reading('FAULTED', 'too many errors')]]));

		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });

		expect(
			(d.prepare('SELECT vdev_state FROM disks WHERE serial = ?').get('S-A') as { vdev_state: string }).vdev_state,
		).toBe('FAULTED');
	});
});
