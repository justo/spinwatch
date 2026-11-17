import { describe, it, expect } from 'vitest';
import { quantizeBands as quantizeSeries, seriesFromSegments } from './stateSeries';
import type { TimelineSegment } from '@spinwatch/shared';
import type { TimeWindow } from './timeWindow';

const quantizeBands = (segments: TimelineSegment[], window: TimeWindow, width: number, now: number) =>
	quantizeSeries(seriesFromSegments(segments), window, width, now);

const seg = (startedAt: number, endedAt: number | null, state: TimelineSegment['state']): TimelineSegment => ({
	startedAt,
	endedAt,
	state,
});

describe('quantizeBands', () => {
	it('returns one unknown band when there are no segments', () => {
		expect(quantizeBands([], { start: 0, end: 100 }, 10, 100)).toEqual([{ x: 0, w: 10, state: 'unknown' }]);
	});

	it('returns one full-width band for a single covering segment', () => {
		expect(quantizeBands([seg(0, 100, 'active')], { start: 0, end: 100 }, 10, 100)).toEqual([
			{ x: 0, w: 10, state: 'active' },
		]);
	});

	it('splits into bands at a state boundary, bounded by width', () => {
		const out = quantizeBands([seg(0, 50, 'active'), seg(50, 100, 'sleep')], { start: 0, end: 100 }, 10, 100);
		expect(out).toEqual([
			{ x: 0, w: 5, state: 'active' },
			{ x: 5, w: 5, state: 'sleep' },
		]);
	});

	it('treats an ongoing segment (endedAt null) as ending at now', () => {
		const out = quantizeBands([seg(0, null, 'active')], { start: 0, end: 100 }, 10, 100);
		expect(out).toEqual([{ x: 0, w: 10, state: 'active' }]);
	});

	it('never emits more bands than pixels of width', () => {
		const segs = Array.from({ length: 500 }, (_, i) => seg(i * 2, i * 2 + 2, i % 2 ? 'active' : 'sleep'));
		const out = quantizeBands(segs, { start: 0, end: 1000 }, 50, 1000);
		expect(out.length).toBeLessThanOrEqual(50);
	});

	// Midpoint sampling alone drops any segment narrower than a column. At a 30d
	// zoom that erases real spin-ups — the failure the wake-marker overlay used to
	// compensate for. Every transition must survive as at least one column.
	describe('sub-pixel rescue', () => {
		// 24h window over 800px: 1px = 108s. A 5-minute wake (TrueNAS's shortest
		// configurable standby, so the shortest a drive can physically stay up) is
		// 2.8px and samples fine. At 30d the same wake is 0.09px.
		const DAY = 86_400_000;
		const wakeAt = (t: number, minutes: number, spanDays: number) => {
			const start = 0;
			const end = spanDays * DAY;
			return quantizeBands(
				[seg(start, t, 'sleep'), seg(t, t + minutes * 60_000, 'active'), seg(t + minutes * 60_000, end, 'sleep')],
				{ start, end },
				800,
				end,
			);
		};

		it('keeps a 5-minute spin-up visible at a 30-day zoom', () => {
			const out = wakeAt(15 * DAY, 5, 30);
			const active = out.filter(b => b.state === 'active');
			expect(active).toHaveLength(1);
			expect(active[0].w).toBe(1);
		});

		it('places the rescued band at the moment it happened', () => {
			const out = wakeAt(15 * DAY, 5, 30);
			const active = out.find(b => b.state === 'active')!;
			expect(active.x).toBeCloseTo(400, 0); // halfway across an 800px track
		});

		it('leaves segments wide enough to sample untouched', () => {
			// 30 minutes at a 24h zoom is ~16.7px — sampled normally, not rescued.
			const out = wakeAt(12 * 3_600_000, 30, 1);
			const active = out.find(b => b.state === 'active')!;
			expect(active.w).toBeGreaterThan(10);
		});

		it('keeps bands contiguous — a rescue must not punch a hole', () => {
			const out = wakeAt(15 * DAY, 5, 30);
			for (let i = 1; i < out.length; i++) {
				expect(out[i].x).toBe(out[i - 1].x + out[i - 1].w);
			}
			expect(out[out.length - 1].x + out[out.length - 1].w).toBe(800);
		});

		it('lets an awake state win a column contested by a sleep state', () => {
			// Two sub-pixel segments landing in the same column at a 30d zoom.
			const end = 30 * DAY;
			const t = 15 * DAY;
			const out = quantizeBands(
				[
					seg(0, t, 'sleep'),
					seg(t, t + 60_000, 'active'),
					seg(t + 60_000, t + 120_000, 'standby'),
					seg(t + 120_000, end, 'sleep'),
				],
				{ start: 0, end },
				800,
				end,
			);
			expect(out.some(b => b.state === 'active')).toBe(true);
		});

		it('still counts many rescued wakes without exceeding the width budget', () => {
			const end = 30 * DAY;
			const segs: ReturnType<typeof seg>[] = [];
			let cursor = 0;
			for (let i = 1; i <= 40; i++) {
				const at = (i / 41) * end;
				segs.push(seg(cursor, at, 'sleep'), seg(at, at + 5 * 60_000, 'active'));
				cursor = at + 5 * 60_000;
			}
			segs.push(seg(cursor, end, 'sleep'));
			const out = quantizeBands(segs, { start: 0, end }, 800, end);
			expect(out.filter(b => b.state === 'active')).toHaveLength(40);
			expect(out.length).toBeLessThanOrEqual(800);
		});
	});
});
