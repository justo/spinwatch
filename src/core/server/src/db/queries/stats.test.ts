import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake } from '../index';
import { getStats } from './stats';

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
});
