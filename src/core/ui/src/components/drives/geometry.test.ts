import { describe, expect, test } from 'vitest';
import type { PowerBin } from '@spinwatch/shared';
import {
	binAt,
	columnPaths,
	drawPaths,
	drawScale,
	labelYs,
	levelLines,
	miniDrawPaths,
	processLanes,
	yOf,
} from './geometry';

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
		by_state: { IDLE: to - from },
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
	const lines = [
		{ state: 'IDLE' as const, watts: 5, guess: null, y: yOf(5, 10), current: false },
		{ state: 'STANDBY_Z' as const, watts: 1, guess: null, y: yOf(1, 10), current: false },
	];
	test('one step per bin at its estimated watts, broken where a bin has nothing observed', () => {
		const { trace } = drawPaths([bin(0, 10), bin(10, 20, { avg_w: null, by_state: {} }), bin(20, 30)], 0, 10, lines);
		const y = yOf(5, 10).toFixed(2);
		expect(trace).toBe(`M0 ${y}L10 ${y}M20 ${y}L30 ${y}`);
	});

	test('a bin split between states sits at their time-weighted mix', () => {
		const { trace } = drawPaths([bin(0, 10, { by_state: { IDLE: 5, STANDBY_Z: 5 } })], 0, 10, lines);
		expect(trace).toBe(`M0 ${yOf(3, 10).toFixed(2)}L10 ${yOf(3, 10).toFixed(2)}`);
	});

	test('the estimate and saved area are drawn only over standby', () => {
		const standby = { busy: 0, awake: 0, low_power: 0, standby: 10, unobserved: 0 };
		const { estimate, saved } = drawPaths(
			[bin(0, 10), bin(10, 20, { avg_w: 1, no_standby_avg_w: 5, seconds: standby })],
			0,
			10,
			lines,
		);
		expect(estimate.startsWith('M10 ')).toBe(true);
		expect(saved).toBe(`M10 ${yOf(5, 10).toFixed(2)}H20V${yOf(1, 10).toFixed(2)}H10Z`);
	});

	test('time in a state with no figure pulls the solid line toward its ? level', () => {
		const withActive = [{ state: 'ACTIVE' as const, watts: null, guess: null, y: 20, current: false }, ...lines];
		const { trace } = drawPaths([bin(0, 10, { by_state: { ACTIVE: 5, IDLE: 5 } })], 0, 10, withActive);
		const mid = ((20 + yOf(5, 10)) / 2).toFixed(2);
		expect(trace).toBe(`M0 ${mid}L10 ${mid}`);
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

test('process lanes keep in-window point events and drop activity outside the half-open window', () => {
	const items = [
		{ name: 'before', from: 60, to: 100 },
		{ name: 'at start', from: 100, to: 100 },
		{ name: 'at end', from: 200, to: 200 },
		{ name: 'after', from: 200, to: 300 },
	];
	expect(processLanes(items, { from: 100, to: 200 })).toEqual([
		{ name: 'at start', bars: [{ from: 100, to: 100 }], seconds: 0 },
	]);
});

describe('levels with no figure', () => {
	const max = 10;
	test('an unknown level with a guess is drawn at it, and the scale makes room', () => {
		const levels = [
			{ state: 'ACTIVE' as const, watts: null, used: true, guess: 6 },
			{ state: 'IDLE_B' as const, watts: 4, used: true },
		];
		const scaled = drawScale([], levels);
		expect(scaled).toBeCloseTo(6 * 1.08);
		const [active] = levelLines(levels, scaled, 'IDLE_B');
		expect(active).toMatchObject({ watts: null, guess: 6 });
		expect(active!.y).toBeCloseTo(yOf(6, scaled));
	});

	test('an unknown level above every known one with no guess falls back to headroom', () => {
		const levels = [
			{ state: 'ACTIVE' as const, watts: null, used: true },
			{ state: 'STANDBY_Z' as const, watts: 1, used: true },
		];
		expect(drawScale([], levels)).toBeCloseTo(1.35);
	});

	test('an unknown STANDBY sits by order: below every awake level, above 0 W, with no headroom', () => {
		const levels = [
			{ state: 'STANDBY' as const, watts: null, used: true },
			{ state: 'IDLE' as const, watts: 7, used: true },
		];
		expect(drawScale([], levels)).toBeCloseTo(7 * 1.08);
		const [idle, standby] = levelLines(levels, max, null);
		expect(idle!.state).toBe('IDLE');
		expect(standby!.y).toBeCloseTo((yOf(7, max) + yOf(0, max)) / 2);
	});

	test('unknown levels between two known ones are spread evenly between them', () => {
		const levels = [
			{ state: 'IDLE' as const, watts: 6, used: true },
			{ state: 'IDLE_B' as const, watts: null, used: true },
			{ state: 'IDLE_C' as const, watts: null, used: true },
			{ state: 'STANDBY_Z' as const, watts: 0, used: true },
		];
		const ys = levelLines(levels, max, null).map(l => l.y);
		const step = (yOf(0, max) - yOf(6, max)) / 3;
		expect(ys[1]).toBeCloseTo(yOf(6, max) + step);
		expect(ys[2]).toBeCloseTo(yOf(6, max) + 2 * step);
	});
});

test('labels that would overlap each other or the 0 W label move up, lines stay put', () => {
	const line = (y: number) => ({ state: 'IDLE' as const, watts: 1, guess: null, y, current: false });
	expect(labelYs([line(50), line(160), line(155)], 168, 11)).toEqual([50, 157, 146]);
});

describe('miniDrawPaths', () => {
	test('steps the average draw, bands the standby saving, and gaps unpriced bins', () => {
		const bins = [
			bin(0, 1, { avg_w: 10, no_standby_avg_w: 10 }),
			bin(1, 2, { avg_w: 1, no_standby_avg_w: 10 }),
			bin(2, 3, { avg_w: null, no_standby_avg_w: null }),
			bin(3, 4, { avg_w: 10, no_standby_avg_w: 10 }),
		];
		const { trace, saved } = miniDrawPaths(bins, 22);
		expect(trace).toBe('M0 2H1V20H2M3 2H4');
		expect(saved).toBe('M1 2H2V20H1Z');
	});
});
