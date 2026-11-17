import { describe, it, expect } from 'vitest';
import type { TimelineSegment } from '@spinwatch/shared';
import { foldPool, seriesFromSegments, seriesToSegments, stateAt } from './stateSeries';

const NOW = 1_000_000;
const seg = (start: number, end: number | null, state: string): TimelineSegment => ({
	startedAt: start,
	endedAt: end,
	state,
});
const fold = (...members: TimelineSegment[][]) => seriesToSegments(foldPool(members.map(seriesFromSegments)));

describe('stateAt', () => {
	const series = seriesFromSegments([seg(0, 100, 'sleep'), seg(100, 200, 'active'), seg(200, null, 'idle')]);
	it('finds the run covering t (top-inclusive, bottom-exclusive)', () => {
		expect(stateAt(series, 0, NOW)).toBe('sleep');
		expect(stateAt(series, 100, NOW)).toBe('active');
		expect(stateAt(series, 199, NOW)).toBe('active');
		expect(stateAt(series, 250, NOW)).toBe('idle'); // ongoing extends past 200
	});
	it('returns null before the history starts', () => {
		expect(stateAt(series, -5, NOW)).toBeNull();
	});
});

describe('foldPool', () => {
	it('takes the most-awake member state in each interval', () => {
		// disk A sleeps then wakes active; disk B idle throughout.
		expect(fold([seg(0, 100, 'sleep'), seg(100, 200, 'active')], [seg(0, 200, 'idle')])).toEqual([
			seg(0, 100, 'idle'),
			seg(100, 200, 'active'),
			seg(200, null, 'unknown'),
		]);
	});

	it('merges consecutive same-state runs', () => {
		expect(fold([seg(0, 100, 'sleep'), seg(100, null, 'sleep')])).toEqual([seg(0, null, 'sleep')]);
	});

	it('leaves the final run ongoing when every member is', () => {
		expect(fold([seg(0, null, 'active')], [seg(0, null, 'sleep')]).at(-1)!.endedAt).toBeNull();
	});

	it('never reads asleep while a member is unsupported (#356)', () => {
		const ata = [seg(0, 100, 'standby'), seg(100, null, 'active')];
		const sas = [seg(0, null, 'unsupported')];
		expect(fold(ata, sas).map(s => s.state)).toEqual(['unsupported', 'active']);
	});

	it('is unknown only when every member is unknown or absent', () => {
		expect(fold([seg(0, 100, 'unknown')], [seg(0, 100, 'unknown')])).toEqual([]);
	});

	it('a present sleeping member beats an absent (unknown) one', () => {
		expect(fold([seg(50, null, 'sleep')], [])).toEqual([seg(50, null, 'sleep')]);
	});

	it('returns empty for no members', () => {
		expect(fold()).toEqual([]);
	});

	// The fold takes no clock: data the server stamped past the browser's `now`
	// is kept, so the pool band never comes up short of the rows it summarises.
	it('keeps data that runs past the marker clock', () => {
		const out = foldPool([
			seriesFromSegments([seg(0, NOW + 20_000, 'sleep')]),
			seriesFromSegments([seg(0, null, 'active')]),
		]);
		expect(stateAt(out, NOW + 10_000, NOW + 30_000)).toBe('active');
	});
});
