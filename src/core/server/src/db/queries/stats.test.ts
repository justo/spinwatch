import { describe, test, expect } from 'bun:test';
import { openMemoryDb, registerDisk, insertWake, finishWakeAttribution, type WakeAttribution } from '../index';
import { getCauses, getStats } from './stats';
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
	test('mixed evidence keeps one process total after a shared TXG and late writer update', () => {
		const db = openMemoryDb();
		registerDisk(db, { device: '/dev/sda', serial: 'S1', pool: 'tank' });
		const at = 1700000000;
		const actor = (source: WakeAttribution['source'], when: number): WakeAttribution => ({
			process_name: 'daemon',
			pool: 'tank',
			source,
			read_count: source === 'disk_read' ? 1 : 0,
			write_count: source === 'disk_read' ? 0 : 1,
			first_event_at: when,
			last_event_at: when,
			confidence: source === 'txg_candidate' ? 'low' : 'high',
			is_primary: true,
		});
		let last = 0;
		for (let i = 0; i < 38; i++) {
			const when = at + i;
			last = insertWake(db, {
				device: '/dev/sda',
				pool: 'tank',
				woken_at: when,
				attributionStatus: 'confirmed',
				attributions: [actor(i < 6 ? 'disk_read' : 'txg_candidate', when)],
			}).wakeEventId;
		}
		const report = () => getCauses(db, at, at + 60);
		expect(report().rows).toMatchObject([
			{ process: 'daemon', wakes: 38, read_misses: 6, likely_writers: 32, txg_contributors: 0 },
		]);
		const verified = actor('txg_writer', at + 37);
		expect(
			finishWakeAttribution(
				db,
				last,
				at + 37,
				'confirmed',
				[
					verified,
					{ ...verified, is_primary: false, process_name: 'peer', relation: 'tie' },
					{ ...verified, is_primary: false, source: 'txg', process_name: 'ZFS txg sync', relation: 'flush' },
				],
				'confirmed',
			),
		).toBe(true);
		expect(report()).toMatchObject({
			attributed_wakes: 38,
			total_wakes: 38,
			rows: [{ process: 'daemon', wakes: 38, read_misses: 6, likely_writers: 31, txg_contributors: 1 }],
		});
	});
});
