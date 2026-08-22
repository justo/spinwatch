import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../db';
import { parentDevice, vdevReadingsByDisk, applyVdevState } from './vdevState';
import type { PoolHealth } from './probe-client';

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
		expect(got.get('/dev/sda')).toEqual({ state: 'FAULTED', note: 'too many errors' });
		expect(got.get('/dev/sdc')).toEqual({ state: 'ONLINE', note: '' });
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
		applyVdevState(d, new Map([['/dev/sda', { state: 'FAULTED', note: 'too many errors' }]]));
		expect(read(d, 'S-A')).toEqual({ vdev_state: 'FAULTED', vdev_note: 'too many errors' });
	});

	test('leaves unmentioned disks untouched', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', { state: 'FAULTED', note: '' }]]));
		expect(read(d, 'S-C').vdev_state).toBe('');
	});

	// Absence means the pool's status could not be read — not that a previously
	// faulted drive recovered. Clearing on absence would make a failing drive
	// flicker back to healthy every time a zpool call failed.
	test('an empty reading set clears nothing', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', { state: 'FAULTED', note: 'x' }]]));
		applyVdevState(d, new Map());
		expect(read(d, 'S-A').vdev_state).toBe('FAULTED');
	});

	test('a later reading overwrites an earlier one', () => {
		const d = db();
		applyVdevState(d, new Map([['/dev/sda', { state: 'FAULTED', note: 'x' }]]));
		applyVdevState(d, new Map([['/dev/sda', { state: 'ONLINE', note: '' }]]));
		expect(read(d, 'S-A')).toEqual({ vdev_state: 'ONLINE', vdev_note: '' });
	});

	test('a device with no disk row is ignored, not an error', () => {
		const d = db();
		expect(() => applyVdevState(d, new Map([['/dev/sdz', { state: 'FAULTED', note: '' }]]))).not.toThrow();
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
		applyVdevState(d, new Map([['/dev/sda', { state: 'FAULTED', note: 'too many errors' }]]));

		registerDisk(d, { device: '/dev/sda', pool: null, serial: 'S-A' });

		expect(d.prepare('SELECT vdev_state, vdev_note FROM disks WHERE serial = ?').get('S-A')).toEqual({
			vdev_state: '',
			vdev_note: '',
		});
	});

	test('a reading survives a poll that changes nothing', () => {
		const d = openMemoryDb();
		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		applyVdevState(d, new Map([['/dev/sda', { state: 'FAULTED', note: 'too many errors' }]]));

		registerDisk(d, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });

		expect(
			(d.prepare('SELECT vdev_state FROM disks WHERE serial = ?').get('S-A') as { vdev_state: string }).vdev_state,
		).toBe('FAULTED');
	});
});
