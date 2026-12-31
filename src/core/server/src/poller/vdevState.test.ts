import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openMemoryDb, registerDisk } from '../db';
import { parentDevice, applyVdevState } from './vdevState';

// One case list with the probe's Go twin: a disagreement means a vdev never
// finds its drive, and the whole feature silently does nothing.
const parentDeviceCases: { device: string; parent: string }[] = JSON.parse(
	readFileSync(join(import.meta.dir, '../../../../probe/internal/drives/parent-device-cases.json'), 'utf8'),
).cases;

describe('parentDevice', () => {
	test('reads the shared case list', () => {
		expect(parentDeviceCases.length).toBeGreaterThan(0);
	});

	test.each(parentDeviceCases.map(c => [c.device, c.parent]))('%p → %p', (device, parent) => {
		expect(parentDevice(device)).toBe(parent);
	});
});

test('only matching leaves set drive colours, without adding health history', () => {
	const db = openMemoryDb();
	const id = registerDisk(db, { pool: 'tank', device: '/dev/sda', serial: 'FIXTURE-A' });
	const state = () => db.query('SELECT vdev_state FROM disks WHERE id = ?').get(id);
	const pool = { name: 'tank', health: 'DEGRADED', vdevs: [{ device: '/dev/sda1', state: 'faulted' }] };
	applyVdevState(db, [pool]);
	expect(state()).toEqual({ vdev_state: 'FAULTED' });
	applyVdevState(db, [
		{ name: 'tank', health: 'UNKNOWN', unreadable: true, vdevs: [] },
		{ name: 'pool2', health: 'ONLINE', vdevs: [{ device: '/dev/sda1', state: 'ONLINE' }] },
	]);
	expect(state()).toEqual({ vdev_state: 'FAULTED' });
	applyVdevState(db, [{ ...pool, vdevs: [{ device: '/dev/sda1', state: 'ONLINE' }] }], new Map([['/dev/sda', {}]]));
	expect(state()).toEqual({ vdev_state: 'FAULTED' });
	applyVdevState(db, [{ ...pool, vdevs: [{ device: '/dev/disk/by-id/fixture', state: 'REMOVED' }] }]);
	expect(state()).toEqual({ vdev_state: '' });
	applyVdevState(db, [{ ...pool, vdevs: [{ device: '/dev/sda1', state: 'ONLINE' }] }]);
	expect(state()).toEqual({ vdev_state: 'ONLINE' });
	expect(db.query('SELECT * FROM vdev_state_history').all()).toEqual([]);
	db.close();
});
