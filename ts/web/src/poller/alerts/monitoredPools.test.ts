import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk } from '../../db';
import { monitoredPools } from './monitoredPools';

describe('monitoredPools', () => {
	test('is empty on a fresh DB', () => {
		expect(monitoredPools(openMemoryDb()).size).toBe(0);
	});

	test('includes pools with an active rotational member', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		registerDisk(db, { device: '/dev/sdb', pool: 'bulkpool', serial: 'S-B' });
		const pools = monitoredPools(db);
		expect(pools.has('tank')).toBe(true);
		expect(pools.has('bulkpool')).toBe(true);
		expect(pools.size).toBe(2);
	});

	test('excludes pool-less allowlist devices (empty pool name)', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sdz', serial: 'S-Z' }); // pool ''
		expect(monitoredPools(db).size).toBe(0);
	});

	test('a pool whose only member has left is no longer monitored', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', pool: 'tank', serial: 'S-A' });
		// Reassign the disk to another pool → the old membership closes.
		registerDisk(db, { device: '/dev/sda', pool: 'pool2', serial: 'S-A' });
		const pools = monitoredPools(db);
		expect(pools.has('tank')).toBe(false);
		expect(pools.has('pool2')).toBe(true);
	});
});
