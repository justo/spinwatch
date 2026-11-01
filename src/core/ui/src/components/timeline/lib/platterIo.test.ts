import { describe, test, expect } from 'vitest';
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

const data = (points: PlatterIoPoint[]): PlatterIoData => ({ stepMs: MIN, points });

// 300px at 3px columns: one column per minute of the 100-minute window.
const layout = (points: PlatterIoPoint[], now = WINDOW.end) => platterLayout(data(points), WINDOW, 300, now);

describe('platterLayout', () => {
	test('nothing recorded is one not-sampled run and no bars', () => {
		expect(layout([])).toEqual({ runs: [{ x: 0, w: 300, measured: false }], bars: [] });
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

	test('paints nothing past now', () => {
		const { runs } = layout(
			Array.from({ length: 100 }, (_, i) => point(i * MIN)),
			50 * MIN,
		);
		expect(runs).toEqual([{ x: 0, w: 153, measured: true }]);
	});

	test('a step wider than a column covers every column it spans', () => {
		const { runs, bars } = platterLayout(
			{ stepMs: 10 * MIN, points: [point(0, { measured: 10, writes: 10, sectorsWritten: 80 })] },
			WINDOW,
			300,
			WINDOW.end,
		);
		expect(runs[0]).toEqual({ x: 0, w: 30, measured: true });
		expect(bars).toHaveLength(10);
		expect(bars.reduce((n, b) => n + b.writes, 0)).toBe(10);
	});
});
