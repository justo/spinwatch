import { describe, test, expect } from 'bun:test';
import { buildZfsAttributions } from './zfs';
import type { ZfsActivity } from '../../probe-client';

const WAKE = new Date('2026-06-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);

function act(kind: ZfsActivity['kind'], offsetSec: number): ZfsActivity {
	return { pool: 'tank', kind, at: new Date((WAKE_UNIX + offsetSec) * 1000).toISOString() };
}

describe('buildZfsAttributions', () => {
	test('empty input → empty output', () => {
		expect(buildZfsAttributions([], WAKE, 'tank')).toEqual([]);
	});

	test('collapses samples by kind, tagged source=zfs', () => {
		const attrs = buildZfsAttributions([act('scrub', -30), act('scrub', -15), act('scrub', -1)], WAKE, 'tank');

		expect(attrs).toEqual([
			{
				process_name: 'ZFS scrub',
				pid: null,
				container_id: null,
				container_name: null,
				pool: 'tank',
				source: 'zfs',
				read_seconds: 0,
				write_seconds: 0,
				first_event_at: WAKE_UNIX - 30,
				last_event_at: WAKE_UNIX - 1,
				confidence: 'high', // observed before the wake
			},
		]);
	});

	test('task seen only after the wake is low confidence (reacted to spinup)', () => {
		const attrs = buildZfsAttributions([act('trim', 5), act('trim', 20)], WAKE, 'tank');
		expect(attrs[0]?.process_name).toBe('ZFS trim');
		expect(attrs[0]?.confidence).toBe('low');
	});

	// #210 taught the probe rebuild, initialize and expand. A kind with no label
	// entry used to reach the DB as process_name: undefined.
	test('a kind with no label entry still names itself', () => {
		const attrs = buildZfsAttributions([act('rebuild', -10)], WAKE, 'tank');
		expect(attrs[0]?.process_name).toBe('ZFS rebuild');
	});

	test('multiple kinds produce one attribution each', () => {
		const attrs = buildZfsAttributions([act('scrub', -10), act('resilver', -10)], WAKE, 'tank');
		expect(attrs.map(a => a.process_name).sort()).toEqual(['ZFS resilver', 'ZFS scrub']);
		expect(attrs.every(a => a.source === 'zfs')).toBe(true);
	});
});
