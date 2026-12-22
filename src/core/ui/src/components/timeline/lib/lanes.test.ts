import { describe, it, expect } from 'vitest';
import { packLanes } from './lanes';

const it_ = (startedAt: number, endedAt: number | null) => ({ startedAt, endedAt });

describe('packLanes', () => {
	it('packs non-overlapping items into a single lane', () => {
		const { placed, laneCount } = packLanes([it_(0, 10), it_(20, 30)], 100);
		expect(laneCount).toBe(1);
		expect(placed.map(p => p.lane)).toEqual([0, 0]);
	});
	it('stacks overlapping items into separate lanes', () => {
		const { placed, laneCount } = packLanes([it_(0, 30), it_(10, 40)], 100);
		expect(laneCount).toBe(2);
		expect(placed.map(p => p.lane)).toEqual([0, 1]);
	});
	it('treats endedAt null as ending at now', () => {
		const { laneCount } = packLanes([it_(0, null), it_(10, 20)], 100);
		expect(laneCount).toBe(2); // first runs to now=100, so they overlap
	});
	it('separates an item starting in the second another ended', () => {
		const { placed } = packLanes([it_(0, 13), it_(13, 13), it_(14, 15)], 100);
		expect(placed.map(p => p.lane)).toEqual([0, 1, 0]);
	});
	it('reuses a freed lane after an item ends', () => {
		const { laneCount } = packLanes([it_(0, 10), it_(10, 20), it_(0, 5)], 100);
		expect(laneCount).toBe(2);
	});
});
