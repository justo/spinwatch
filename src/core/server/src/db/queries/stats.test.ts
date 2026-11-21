import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake } from '../index';
import { getStats } from './stats';
import { setPoolMonitored } from './poolMonitoring';

describe('getStats', () => {
	// The cards read "24H": a calendar-day count read 0 just after midnight UTC.
	test('counts wakes over the last 24 hours, not since midnight', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', serial: 'S1', pool: 'tank' });
		const now = Math.floor(Date.now() / 1000);
		for (const ago of [60, 20 * 3600, 23.9 * 3600, 25 * 3600]) {
			insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: Math.round(now - ago) });
		}
		expect(getStats(db)).toMatchObject({ wakes_24h: 3, wakes_7d: 4 });
	});

	test('leaves out wakes on a pool switched off', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', serial: 'S1', pool: 'tank' });
		registerDisk(db, { device: '/dev/sdb', serial: 'S2', pool: 'pool2' });
		const now = Math.floor(Date.now() / 1000);
		insertWake(db, { device: '/dev/sda', pool: 'tank', woken_at: now - 60 });
		insertWake(db, { device: '/dev/sdb', pool: 'pool2', woken_at: now - 60 });
		setPoolMonitored(db, 'pool2', false, now);
		expect(getStats(db)).toMatchObject({ wakes_24h: 1, wakes_7d: 1, wakes_30d: 1 });
	});
});
