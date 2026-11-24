import { describe, expect, test } from 'vitest';
import type { PowerBin } from '@spinwatch/shared';
import { binAt, columnPaths, drawPaths, drawScale, levelLines, processLanes, yOf } from './geometry';

function bin(from: number, to: number, p: Partial<PowerBin> = {}): PowerBin {
	return {
		from,
		to,
		seconds: { busy: 0, awake: to - from, low_power: 0, standby: 0, unobserved: 0 },
		used_wh: null,
		no_standby_wh: null,
		avg_w: 5,
		no_standby_avg_w: 5,
		wakes: 0,
		...p,
	};
}

describe('columnPaths', () => {
	test('stacks state shares top to bottom, the remainder unobserved', () => {
		const p = columnPaths(
			[bin(100, 200, { seconds: { busy: 10, awake: 20, low_power: 0, standby: 50, unobserved: 20 } })],
			100,
			10,
		);
		expect(p.awake).toBe('M0 0.00h100v3.00h-100Z');
		expect(p.standby).toBe('M0 3.00h100v5.00h-100Z');
		expect(p.unobserved).toBe('M0 8.00h100v2.00h-100Z');
		expect(p.low_power).toBe('');
	});
});

test('binAt finds the bin holding a time', () => {
	const bins = [bin(0, 60), bin(60, 120)];
	expect([binAt(bins, 0), binAt(bins, 60), binAt(bins, 119), binAt(bins, 120)]).toEqual([0, 1, 1, -1]);
});

describe('drawPaths', () => {
	test('a step per bin, broken where a bin has no figure', () => {
		const { trace } = drawPaths([bin(0, 10), bin(10, 20, { avg_w: null }), bin(20, 30)], 0, 10);
		const y = yOf(5, 10).toFixed(2);
		expect(trace).toBe(`M0 ${y}L10 ${y}M20 ${y}L30 ${y}`);
	});

	test('the estimate and saved area are drawn only over standby', () => {
		const standby = { busy: 0, awake: 0, low_power: 0, standby: 10, unobserved: 0 };
		const { estimate, saved } = drawPaths(
			[bin(0, 10), bin(10, 20, { avg_w: 1, no_standby_avg_w: 5, seconds: standby })],
			0,
			10,
		);
		expect(estimate.startsWith('M10 ')).toBe(true);
		expect(saved).toBe(`M10 ${yOf(5, 10).toFixed(2)}H20V${yOf(1, 10).toFixed(2)}H10Z`);
	});
});

test('levelLines keeps used levels and the current one', () => {
	const lines = levelLines(
		[
			{ state: 'ACTIVE', watts: 8, used: false },
			{ state: 'IDLE', watts: 5, used: true },
			{ state: 'STANDBY_Z', watts: 1, used: false },
		],
		10,
		'STANDBY_Z',
	);
	expect(lines.map(l => [l.state, l.current])).toEqual([
		['IDLE', false],
		['STANDBY_Z', true],
	]);
});

test('processLanes gives the busiest names a lane and folds the rest', () => {
	const box = { from: 0, to: 100 };
	const items = ['a', 'b', 'c', 'd', 'e'].map((name, i) => ({ name, from: 0, to: 50 - i * 5 }));
	const lanes = processLanes(items, box, 3);
	expect(lanes.map(l => l.name)).toEqual(['a', 'b', '3 others']);
	expect(lanes[2]!.bars).toHaveLength(3);
});

test('a used level with no figure gets headroom and a line above every known level', () => {
	const levels = [
		{ state: 'ACTIVE' as const, watts: null, used: true },
		{ state: 'IDLE' as const, watts: 5, used: true },
	];
	const max = drawScale([], levels);
	expect(max).toBeCloseTo(5 * 1.35);
	const [active, idle] = levelLines(levels, max, 'IDLE');
	expect(active!.watts).toBeNull();
	expect(active!.y).toBeLessThan(idle!.y);
});

test('with no ACTIVE figure, a busy bin is drawn its busy share of the way to the (?) line, in its own path', () => {
	const busy = { busy: 30, awake: 30, low_power: 0, standby: 0, unobserved: 0 };
	const max = 10;
	const unknownY = yOf(9, max);
	const { trace, proxy } = drawPaths([bin(0, 60), bin(60, 120, { seconds: busy })], 0, max, unknownY);
	const base = yOf(5, max);
	expect(trace).toBe(`M0 ${base.toFixed(2)}L60 ${base.toFixed(2)}`);
	const mid = (base + 0.5 * (unknownY - base)).toFixed(2);
	expect(proxy).toBe(`M60 ${base.toFixed(2)}L60 ${mid}L120 ${mid}`);
	expect(drawPaths([bin(60, 120, { seconds: busy })], 0, max).proxy).toBe('');
});
