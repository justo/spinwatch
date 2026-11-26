import { describe, test, expect } from 'vitest';
import { PENDING_MS } from '@spinwatch/shared';
import { platterLayout, type PlatterIoData, type PlatterIoPoint } from './platterIo';

const MIN = 60_000;
const WINDOW = { start: 0, end: 100 * MIN };

const point = (at: number, partial: Partial<PlatterIoPoint> = {}): PlatterIoPoint => ({
	at,
	reads: 0,
	writes: 0,
	sectorsRead: 0,
	sectorsWritten: 0,
	measured: 1,
	reset: 0,
	...partial,
});

const data = (points: PlatterIoPoint[], over: Partial<PlatterIoData> = {}): PlatterIoData => ({
	stepMs: MIN,
	bucketMs: MIN,
	recordedTo: null,
	points,
	...over,
});

// 300px at 3px columns: one column per minute of the 100-minute window.
const layout = (points: PlatterIoPoint[], now = WINDOW.end, over: Partial<PlatterIoData> = {}) =>
	platterLayout(data(points, over), WINDOW, 300, now);

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('platterLayout', () => {
	test('nothing recorded is one not-sampled run and no bars', () => {
		expect(layout([])).toEqual({ runs: [{ x: 0, w: 300, measured: false }], bars: [], native: false });
	});

	test('a measured idle stretch is a measured run with no bars', () => {
		const { runs, bars } = layout(Array.from({ length: 10 }, (_, i) => point((20 + i) * MIN)));
		expect(runs).toEqual([
			{ x: 0, w: 60, measured: false },
			{ x: 60, w: 30, measured: true },
			{ x: 90, w: 210, measured: false },
		]);
		expect(bars).toEqual([]);
	});

	test('a mostly unsampled step is never drawn as idle', () => {
		const tenMin = (measured: number, reset = 0) =>
			platterLayout(data([point(0, { measured, reset })], { stepMs: 10 * MIN }), WINDOW, 300, WINDOW.end).runs[0]!;
		expect(tenMin(1).measured).toBe(false);
		expect(tenMin(4).measured).toBe(false);
		expect(tenMin(6).measured).toBe(true);
		// Resets are buckets that measured nothing, so they count against coverage.
		expect(tenMin(2, 8).measured).toBe(false);
	});

	test('a reset alone is not a measurement', () => {
		const { runs } = layout([point(10 * MIN, { measured: 0, reset: 1 })]);
		expect(runs.every(r => !r.measured)).toBe(true);
	});

	test('busy minutes are bars, scaled against the busiest and split by writes', () => {
		const { bars } = layout([
			point(0, { reads: 1, sectorsRead: 8 }),
			point(MIN, { writes: 300, sectorsWritten: 10_000, reads: 100, sectorsRead: 10_000 }),
		]);
		expect(bars).toHaveLength(2);
		expect(bars[1]!.h).toBe(1);
		expect(bars[0]!.h).toBeGreaterThanOrEqual(0.25);
		expect(bars[0]!.h).toBeLessThan(1);
		expect(bars[0]!.writeShare).toBe(0);
		expect(bars[1]!.writeShare).toBe(0.5);
		expect(bars[1]!.bytes).toBe(20_000 * 512);
	});

	test('a step wider than two columns is one flat block, not spread across columns', () => {
		const { runs, bars, native } = platterLayout(
			data([point(0, { measured: 10, writes: 10, sectorsWritten: 80 })], { stepMs: 10 * MIN }),
			WINDOW,
			300,
			WINDOW.end,
		);
		expect(native).toBe(true);
		expect(runs[0]).toEqual({ x: 0, w: 30, measured: true });
		expect(bars).toHaveLength(1);
		expect(bars[0]).toMatchObject({ x: 0, w: 30, writes: 10 });
	});

	test('a step straddling the window edge is clipped, keeping its whole count', () => {
		const { bars } = platterLayout(
			data([point(-5 * MIN, { measured: 10, writes: 100, sectorsWritten: 800 })], { stepMs: 10 * MIN }),
			WINDOW,
			300,
			WINDOW.end,
		);
		expect(bars).toHaveLength(1);
		expect(bars[0]).toMatchObject({ x: 0, w: 15, writes: 100 });
	});

	test('step blocks sit on step boundaries, not on the window start', () => {
		const window = { start: 30_000, end: 5 * MIN + 30_000 };
		const points = Array.from({ length: 6 }, (_, i) => point(i * MIN, { writes: 1, sectorsWritten: 8 }));
		const { bars } = platterLayout(data(points), window, 1000, window.end);
		expect(bars.map(b => Math.round(b.x))).toEqual([0, 100, 300, 500, 700, 900]);
		expect(bars.map(b => Math.round(b.w))).toEqual([100, 200, 200, 200, 200, 100]);
	});

	test('a clipped block keeps the recorded coverage of its whole interval', () => {
		const { runs } = platterLayout(
			data([point(-9 * MIN, { measured: 2 })], { stepMs: 10 * MIN }),
			WINDOW,
			300,
			WINDOW.end,
		);
		expect(runs[0]).toMatchObject({ measured: false });
	});

	test('stops at the newest recorded bucket rather than hatching the pending tail', () => {
		const recordedTo = 48 * MIN;
		const { runs } = layout(
			Array.from({ length: 48 }, (_, i) => point(i * MIN)),
			recordedTo + 105_000,
			{ recordedTo },
		);
		expect(runs).toEqual([{ x: 0, w: 144, measured: true }]);
	});

	test('a recorder that stopped long ago is a gap, not pending', () => {
		const now = 50 * MIN;
		const recordedTo = now - PENDING_MS - MIN;
		const { runs } = layout(
			Array.from({ length: 44 }, (_, i) => point(i * MIN)),
			now,
			{ recordedTo },
		);
		expect(runs.at(-1)).toMatchObject({ measured: false });
		expect(sum(runs.map(r => r.w))).toBeCloseTo(150);
	});

	test('a live step counts coverage against only what has been recorded of it', () => {
		const now = 100 * MIN;
		const { runs } = platterLayout(
			data([point(96 * MIN, { measured: 2 })], { stepMs: 4 * MIN, recordedTo: 98 * MIN }),
			WINDOW,
			300,
			now,
		);
		expect(runs.at(-1)).toEqual({ x: 288, w: 6, measured: true });
	});
});
