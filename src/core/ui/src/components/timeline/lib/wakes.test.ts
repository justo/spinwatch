import { describe, expect, test } from 'vitest';
import type { TimelineWake } from '@spinwatch/shared';
import { countWakes, upsertWake, type HeldWakes } from './wakes';

const wake = (id: number, woken_at: number, disk_ids: number[], pool: string | null = 'tank'): TimelineWake => ({
	id,
	woken_at,
	pool,
	disk_ids,
});
const held = (events: TimelineWake[], start = 0, end = Infinity): HeldWakes => ({ range: { start, end }, events });
const onTank = (w: TimelineWake) => w.pool === 'tank';
const onDisk = (id: number) => (w: TimelineWake) => w.disk_ids.includes(id);
const W = { start: 100_000, end: 200_000 };

describe('countWakes', () => {
	test('a wake of several drives is one pool wake and one wake for each member', () => {
		const h = held([wake(1, 150, [1, 2])]);
		expect(countWakes(h, W, onTank)).toBe(1);
		expect(countWakes(h, W, onDisk(1))).toBe(1);
		expect(countWakes(h, W, onDisk(2))).toBe(1);
	});

	test('a drive or pool with no wakes reads 0', () => {
		const h = held([wake(1, 150, [1], 'pool2')]);
		expect(countWakes(h, W, onTank)).toBe(0);
		expect(countWakes(h, W, onDisk(3))).toBe(0);
	});

	test('counts a wake on the opening edge and not one on the closing edge, as Power does', () => {
		const h = held([wake(1, 99, [1]), wake(2, 100, [1]), wake(3, 199, [1]), wake(4, 200, [1])]);
		expect(countWakes(h, W, onTank)).toBe(2);
	});

	test('follows a zoomed window inside what is held', () => {
		const h = held([wake(1, 110, [1]), wake(2, 150, [1]), wake(3, 190, [1])]);
		expect(countWakes(h, { start: 140_500, end: 160_500 }, onTank)).toBe(1);
	});

	test('is unknown, not 0, for a window the held wakes do not cover', () => {
		expect(countWakes(null, W, onTank)).toBeNull();
		expect(countWakes(held([], 100_001), W, onTank)).toBeNull();
		expect(countWakes(held([], 0, 199_999), W, onTank)).toBeNull();
		expect(countWakes(held([], 100_000, 200_000), W, onTank)).toBe(0);
	});
});

test('upsertWake adds a drive that joins late to the wake already held', () => {
	const events = upsertWake([wake(1, 150, [1])], wake(1, 150, [1, 2]));
	expect(events).toEqual([wake(1, 150, [1, 2])]);
	expect(upsertWake(events, wake(2, 160, [1]))).toHaveLength(2);
});
