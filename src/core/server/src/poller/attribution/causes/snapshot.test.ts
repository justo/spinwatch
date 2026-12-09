import { describe, test, expect } from 'bun:test';
import { buildSnapshotAttributions } from './snapshot';
import type { ZfsSnapshotBatch } from '../../probe-client';

const WAKE = new Date('2026-06-09T12:00:00Z');
const WAKE_UNIX = Math.floor(WAKE.getTime() / 1000);
const at = (offsetSec: number) => new Date((WAKE_UNIX + offsetSec) * 1000).toISOString();

function batch(over: Partial<ZfsSnapshotBatch>): ZfsSnapshotBatch {
	return {
		pool: 'tank',
		op: 'create',
		dataset: 'tank/media',
		names: ['auto-2026-06-09_12-00'],
		count: 3,
		start: at(-5),
		end: at(-5),
		...over,
	};
}

describe('buildSnapshotAttributions', () => {
	test('null or empty input → nothing', () => {
		expect(buildSnapshotAttributions([], WAKE, 'tank')).toEqual([]);
		expect(buildSnapshotAttributions(null as unknown as ZfsSnapshotBatch[], WAKE, 'tank')).toEqual([]);
	});

	test('a recursive snapshot before the wake is one high-confidence zfs cause', () => {
		expect(buildSnapshotAttributions([batch({})], WAKE, 'tank')).toEqual([
			{
				process_name: 'ZFS snapshot',
				pid: null,
				container_id: null,
				container_name: null,
				pool: 'tank',
				source: 'zfs',
				read_seconds: 0,
				write_seconds: 0,
				first_event_at: WAKE_UNIX - 5,
				last_event_at: WAKE_UNIX - 5,
				confidence: 'high',
				dataset: 'tank/media',
				detail: '3 snapshots under tank/media · @auto-2026-06-09_12-00',
			},
		]);
	});

	test('a prune split across probe batches collapses into one destroy cause', () => {
		const attrs = buildSnapshotAttributions(
			[
				batch({ op: 'destroy', dataset: 'tank/media/a', names: ['a1', 'a2'], count: 2, start: at(-30), end: at(-28) }),
				batch({
					op: 'destroy',
					dataset: 'tank/media/b',
					names: ['a2', 'a3', 'a4'],
					count: 9,
					start: at(-10),
					end: at(-8),
				}),
				batch({ start: at(-40), end: at(-40) }),
			],
			WAKE,
			'tank',
		);
		const destroy = attrs.find(a => a.process_name === 'ZFS snapshot destroy');
		expect(attrs).toHaveLength(2);
		expect(destroy).toMatchObject({
			first_event_at: WAKE_UNIX - 30,
			last_event_at: WAKE_UNIX - 8,
			dataset: 'tank/media',
			detail: '11 snapshots under tank/media · @a1, @a2, @a3 +1',
		});
	});

	test('a snapshot only after the wake is low confidence; a single one reads singular', () => {
		const [attr] = buildSnapshotAttributions([batch({ count: 1, start: at(10), end: at(10) })], WAKE, 'tank');
		expect(attr!.confidence).toBe('low');
		expect(attr!.detail).toBe('1 snapshot of tank/media · @auto-2026-06-09_12-00');
	});

	test('names the probe capped are not miscounted as the whole list', () => {
		const names = Array.from({ length: 8 }, (_, i) => `auto-${i}`);
		const [attr] = buildSnapshotAttributions(
			[batch({ op: 'destroy', dataset: 'tank/ds', names, count: 50 })],
			WAKE,
			'tank',
		);
		expect(attr!.detail).toBe('50 snapshots under tank/ds · @auto-0, @auto-1, @auto-2 +5 or more');
	});
});
