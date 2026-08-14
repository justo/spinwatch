import { describe, it, expect } from 'vitest';
import type { TimelineSegment, TimelineWakeEvent } from '@spinwatch/shared';
import { aggregatePoolSegments, aggregatePoolWakes, stateAt } from './poolAggregate';

const NOW = 1_000_000;
const seg = (start: number, end: number | null, state: string): TimelineSegment => ({
	startedAt: start,
	endedAt: end,
	state,
});

describe('stateAt', () => {
	const segs = [seg(0, 100, 'sleep'), seg(100, 200, 'active'), seg(200, null, 'idle')];
	it('finds the segment covering t (top-inclusive, bottom-exclusive)', () => {
		expect(stateAt(segs, 0, NOW)).toBe('sleep');
		expect(stateAt(segs, 100, NOW)).toBe('active');
		expect(stateAt(segs, 199, NOW)).toBe('active');
		expect(stateAt(segs, 250, NOW)).toBe('idle'); // ongoing extends past 200
	});
	it('returns null outside every segment', () => {
		expect(stateAt(segs, -5, NOW)).toBeNull();
	});
});

describe('aggregatePoolSegments', () => {
	it('takes the most-awake member state in each interval', () => {
		// disk A sleeps then wakes active; disk B idle throughout.
		const a = [seg(0, 100, 'sleep'), seg(100, 200, 'active')];
		const b = [seg(0, 200, 'idle')];
		const out = aggregatePoolSegments([{ segments: a }, { segments: b }], 200);
		// [0,100): max(sleep, idle) = idle ; [100,200): max(active, idle) = active
		expect(out.map(s => s.state)).toEqual(['idle', 'active']);
		expect(out[0].startedAt).toBe(0);
		expect(out[1].startedAt).toBe(100);
	});

	it('merges consecutive same-state runs', () => {
		const a = [seg(0, 100, 'sleep'), seg(100, 200, 'sleep')];
		const out = aggregatePoolSegments([{ segments: a }], 200);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({ startedAt: 0, state: 'sleep' });
	});

	it('leaves the final run ongoing when it reaches now', () => {
		const a = [seg(0, NOW, 'active')];
		const out = aggregatePoolSegments([{ segments: a }], NOW);
		expect(out[out.length - 1].endedAt).toBeNull();
	});

	it('is unknown only when every member is unknown/absent', () => {
		const a = [seg(0, 100, 'unknown')];
		const b = [seg(0, 100, 'unknown')];
		const out = aggregatePoolSegments([{ segments: a }, { segments: b }], 100);
		expect(out.every(s => s.state === 'unknown')).toBe(true);
	});

	it('a present sleeping member beats an absent (unknown) one', () => {
		const a = [seg(50, 100, 'sleep')]; // covers only the back half
		const b: TimelineSegment[] = [];
		const out = aggregatePoolSegments([{ segments: a }, { segments: b }], 100);
		// only boundaries 50 and 100 exist → one interval, sleep
		expect(out).toEqual([{ startedAt: 50, endedAt: null, state: 'sleep' }]);
	});

	it('returns empty for no members', () => {
		expect(aggregatePoolSegments([], NOW)).toEqual([]);
	});
});

describe('aggregatePoolWakes', () => {
	const wake = (at: number, waker: string, confidence: TimelineWakeEvent['confidence']): TimelineWakeEvent => ({
		at,
		waker,
		confidence,
	});
	it('dedupes the same wake across members, keeping highest confidence', () => {
		const out = aggregatePoolWakes([
			[wake(10, 'rsync', 'low')],
			[wake(10, 'rsync', 'high'), wake(20, 'cron', 'medium')],
		]);
		expect(out).toEqual([wake(10, 'rsync', 'high'), wake(20, 'cron', 'medium')]);
	});
});

describe('aggregate horizon vs the marker clock', () => {
	// Member segments are clipped at the SERVER's coverage end; `now` is the browser
	// clock the marker sits at. They are not the same instant, and the fold must run
	// to the data's horizon or the pool band comes up short of the very per-disk rows
	// it summarises.
	const NOW = 1_000_000;
	const AHEAD = NOW + 20_000;

	it('keeps a band whose data runs past now, instead of dropping it', () => {
		const out = aggregatePoolSegments([{ segments: [{ startedAt: 0, endedAt: AHEAD, state: 'active' }] }], NOW);
		expect(out).toHaveLength(1);
		expect(out[0].state).toBe('active');
		// It reaches the data's end, not the marker's clock.
		expect(out[0].endedAt).toBe(null); // ongoing: the run reaches the horizon
	});

	it('folds members whose extents straddle now', () => {
		const out = aggregatePoolSegments(
			[
				{ segments: [{ startedAt: 0, endedAt: AHEAD, state: 'sleep' }] },
				{ segments: [{ startedAt: 0, endedAt: AHEAD, state: 'active' }] },
			],
			NOW,
		);
		// Most-awake member wins, and the band still spans the full extent.
		expect(out.map(s => s.state)).toEqual(['active']);
		expect(out[0].startedAt).toBe(0);
	});

	it('still stops at now when the data ends before it', () => {
		const out = aggregatePoolSegments([{ segments: [{ startedAt: 0, endedAt: NOW - 50_000, state: 'active' }] }], NOW);
		expect(out).toHaveLength(1);
		expect(out[0].endedAt).toBe(NOW - 50_000);
	});
});
